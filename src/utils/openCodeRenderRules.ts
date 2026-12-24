/**
 * @description How an OpenCode turn is shown in a topic, the same on both OpenCode backends: how long streamed text, reasoning
 * and status updates are gathered before they are sent, and the wording of a tool's status line.
 */

/** Delay (ms) to batch streamed text deltas before emitting an output event. */
export const sseOutputBatchMs = 500;
/** Delay (ms) for live `thinking` emits — the reasoning delta stream is chatty, so live frames are coalesced like text deltas. */
export const reasoningLiveEmitMs = 400;
/** Delay (ms) for status updates, so a burst of tool state changes is one message. */
export const statusDebounceMs = 400;

/** A tool call as OpenCode reports it, as far as the status line reads it. */
export interface OpenCodeToolStatusState {
  status?: string;
  title?: string;
  error?: string;
}

/** @description The status line of a tool call: its state's mark, then its title (the tool's name without one). */
export function buildOpenCodeToolStatusText(toolName: string, state: OpenCodeToolStatusState): string {
  switch (state.status) {
    case 'pending':
      return `🔄 ${toolName}...`;
    case 'running':
      return `🔧 ${state.title || toolName}...`;
    case 'completed':
      return `✅ ${state.title || toolName}`;
    case 'error':
      return `❌ ${toolName}: ${state.error || 'failed'}`;
    default:
      return `🔧 ${toolName}`;
  }
}

const providerRetryReasonMaxChars = 120;

/**
 * @description One-line, length-bounded form of a provider's retry message for
 * the user notice.
 */
export function summarizeProviderRetryReason(message: string): string {
  const oneLine = message.replace(/\s+/g, ' ').trim();
  return oneLine.length > providerRetryReasonMaxChars
    ? `${oneLine.slice(0, providerRetryReasonMaxChars - 1)}…`
    : oneLine;
}
