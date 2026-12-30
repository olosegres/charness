/**
 * @description Pure parser for the `claude` CLI's
 * `--output-format stream-json` protocol (the `claude-json-stream` adapter's
 * event core). Kept dependency-free and side-effect-free so it is unit-testable
 * against REAL captured stream-json samples (see `claudeStreamJson.test.ts`):
 * the adapter feeds every stdout chunk through {@link ClaudeStreamLineReader}
 * (partial-line buffering across chunks) and each complete line through
 * {@link classifyClaudeStreamMessage}, which maps ONE stream-json message to a
 * list of backend-neutral {@link ClaudeStreamAction}s the adapter then turns
 * into `AgentAdapter` events.
 *
 * The wire format was reverse-engineered from a live `claude -p
 * --input-format stream-json --output-format stream-json` run (v2.1.201) and
 * cross-read against `@anthropic-ai/claude-agent-sdk` `sdk.d.ts` /`sdk.mjs`.
 * Every event type below is backed by a captured sample.
 */

import type { AgentAuthErrorReason } from '../types';
import type { ScheduledWakeupSource } from './claudeScheduledJobs';
import { checkIsRecord } from './checkIsRecord';
import { interruptMarkerPrefix } from './claudeUserEntry';

/**
 * @description Newline-delimited-JSON reader with partial-line buffering. The
 * CLI writes one JSON object per line, but a stdout chunk can split a line at
 * any byte (a mid-line truncation), so a naive `chunk.split('\n')` would try to
 * `JSON.parse` half a line. {@link push} returns only the COMPLETE lines seen so
 * far and retains the trailing partial in {@link buffer} until its newline
 * arrives in a later chunk.
 */
export class ClaudeStreamLineReader {
  private buffer = '';
  private bufferedByteCount = 0;

  /** Feed a stdout chunk. */
  push(chunk: string): void {
    this.buffer += chunk;
    this.bufferedByteCount += Buffer.byteLength(chunk, 'utf8');
  }

  /** The next complete (newline-terminated) line, taken off the buffer; `null` when only a partial one, or nothing, is left.
   *  Blank lines are dropped. */
  takeLine(): string | null {
    let line = '';
    let newLineIndex = this.buffer.indexOf('\n');
    while (newLineIndex >= 0 && !line.trim()) {
      line = this.buffer.slice(0, newLineIndex);
      this.buffer = this.buffer.slice(newLineIndex + 1);
      this.bufferedByteCount -= Buffer.byteLength(line, 'utf8') + 1;
      newLineIndex = this.buffer.indexOf('\n');
    }
    return line.trim() ? line : null;
  }

  /** The bytes fed and not taken yet: the lines after the last one taken, and the partial one. */
  get pendingByteCount(): number {
    return this.bufferedByteCount;
  }
}

/** Parse one NDJSON line to a record, or `null` for blank / malformed
 *  (a torn line that slipped past the reader) — never throws. */
export function parseStreamJsonLine(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  return checkIsRecord(parsed) ? parsed : null;
}

/**
 * @description Backend-neutral action produced from ONE stream-json message.
 * The adapter turns these into `AgentAdapter` events (accumulation / debounce /
 * control-channel handling stay in the adapter; classification stays pure here).
 */
export type ClaudeStreamAction =
  /** `system/init` — the session is up (first one carries the authoritative id).
   *  `claudeCodeVersion` is the CLI's own version (`claude_code_version`) — the
   *  auto-stop gate reads it (`utils/claudeCodeVersion.ts`). */
  | { kind: 'init'; sessionId: string | null; model: string | null; apiKeySource: string | null; claudeCodeVersion: string | null }
  /** A streamed answer-text delta (`content_block_delta` `text_delta`). */
  | { kind: 'textDelta'; text: string; isSubagent: boolean }
  /** A streamed reasoning delta (`content_block_delta` `thinking_delta`; a narration one is a `textDelta`). */
  | { kind: 'thinkingDelta'; text: string; isSubagent: boolean }
  /** A settled assistant `tool_use` block → drives the transient tool status. */
  | { kind: 'toolUse'; tool: string; toolUseId: string; isSubagent: boolean }
  /** A `tool_result` fed back in a `user` message → the `toolResult` event. */
  | { kind: 'toolResult'; toolUseId: string; output: string; isSubagent: boolean; isError: boolean }
  /** The turn ended (`result`); `resultText` is the final answer text; `usage`
   *  is the turn's token accounting (`null` when the frame carries none);
   *  `totalCostUsd` is the CLI's `total_cost_usd` — the CONVERSATION's running
   *  cost (restored from the transcript on `--resume`), `null` when absent;
   *  `isInterrupted`: whether the CLI says an interrupt ended it, `null` when it does not say how the turn ended. */
  | { kind: 'turnEnd'; isError: boolean; isInterrupted: boolean | null; errorText: string | null; resultText: string | null; usage: ClaudeTurnUsage | null; totalCostUsd: number | null }
  /**
   * `system/background_tasks_changed` — the CLI's CURRENT list of background
   * tasks (a background Bash / Monitor = `local_bash`, a background sub-agent =
   * `local_agent`), re-sent whole on every change; an empty list means nothing
   * runs in the background. A finished task starts its own turn
   * (`task_notification`). Probed on Claude Code 2.1.287 — older CLIs never emit
   * it, which is why auto-stop is gated on the version.
   */
  | { kind: 'backgroundTasks'; tasks: ClaudeBackgroundTask[] }
  /**
   * `system/task_notification` — a task reached its end. For a task in the
   * background list the CLI empties the list right AFTER this frame and then
   * starts the task's own turn (the agent reads the result), the turn's first
   * output only after the API round-trip — measured live on 2.1.310. A
   * foreground task's notification (mid-turn, never in the list) starts nothing.
   * `toolUseId`: the call that started the task (a sub-agent's `Agent` call).
   */
  | { kind: 'taskNotification'; taskId: string; toolUseId: string | null }
  /**
   * A sub-agent runs: its `system/task_started`, then every frame of its own. `toolUseId` is the call that started it, `title` the
   * description the agent gave it (measured on 2.1.358: `description` of the start, `task_description` of its own frames).
   */
  | { kind: 'subagentActive'; toolUseId: string; taskId: string | null; title: string | null }
  /**
   * A turn STARTS before its first output: `system/session_state_changed`
   * `running` / `requires_action` (emitted only under
   * `CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS`), or a `command_lifecycle` frame
   * `started` by a session-only job firing — `wakeup_source: "schedule_wakeup"`
   * for a `CronCreate` job, `"loop_wakeup"` for the `ScheduleWakeup` one (probed
   * live on 2.1.310). The CLI's `idle` state is NOT mapped: it fires after every
   * `result` while a background task still runs.
   */
  | { kind: 'turnStarted'; wakeupSource: ScheduledWakeupSource | null }
  /** A control_request off stdout (permission / AskUserQuestion / dialog). */
  | {
      kind: 'controlRequest';
      requestId: string;
      subtype: string;
      toolName?: string;
      input?: Record<string, unknown>;
      toolUseId?: string;
      dialogKind?: string;
    }
  /**
   * A control_response off stdout — the CLI's reply to a control_request the BOT
   * wrote (the `initialize` handshake, the MCP `mcp_status` / `mcp_reconnect`
   * round-trips). `payload` is the INNER `response` record, present only for a
   * data-returning subtype. (The adapter also WRITES frames of this type to
   * stdin when answering a `can_use_tool`; that is an unrelated write path.)
   */
  | { kind: 'controlResponse'; requestId: string; isSuccess: boolean; payload: Record<string, unknown> | null }
  /** `system/status` carrying a `/compact` outcome (`compact_result` /
   *  `compact_error`) — how the json-stream backend confirms a compaction ran. */
  | { kind: 'compactStatus'; result: string | null; error: string | null }
  /** `system/compact_boundary` — a completed compaction; `compact_metadata`
   *  carries `trigger` (manual/auto) and pre/post token counts. */
  | { kind: 'compactBoundary'; trigger: string | null; preTokens: number | null; postTokens: number | null }
  /** `system/api_retry` — a provider retry the CLI is performing. */
  | { kind: 'apiRetry'; text: string }
  /**
   * `rate_limit_event` — subscription usage window signal, one per API request. `status` is `allowed` /
   * `allowed_warning` / `rejected`, `rateLimitType` + `resetsAtMs` name the window the status is about, and
   * `windows` lifts `rate_limit_info.unifiedWindows` (`five_hour`, `seven_day`, `seven_day_overage_included`
   * with `utilization` 0..1 and a reset instant) — the per-profile usage cache feeds on them (`utils/claudeUsage.ts`).
   */
  | {
      kind: 'rateLimit';
      rateLimitType: string | null;
      utilization: number | null;
      status: string | null;
      resetsAtMs: number | null;
      windows: Array<{ name: string; utilization: number; resetsAtMs: number | null }>;
    }
  /** `--replay-user-messages` echo of a message the BOT wrote — the input-ack
   *  signal (see {@link checkIsOwnInputEcho} for the user lines that are not). `text` is
   *  the echoed content when it is plain text, `null` for any other shape: messages the
   *  CLI takes in together are echoed as ONE line carrying their texts joined by a newline. */
  | { kind: 'userEcho'; text: string | null }
  /**
   * The main thread's `assistant` message that wraps an API error carries the CLI's own code of it in `error`
   * (`authentication_failed`, `oauth_org_not_allowed`, `rate_limit`, …), ahead of the turn's `result` — which repeats only
   * the message text (measured on 2.1.304: «Not logged in · Please run /login», `is_error: true`). The adapter keeps it for
   * that turn end ({@link getClaudeAuthErrorCodeReason}).
   */
  | { kind: 'apiErrorCode'; code: string };

/** The CLI's code of a turn whose model the API refused: it does not exist, or the account has no access to it (measured on 2.1.358). */
export const modelNotFoundErrorCode = 'model_not_found';

/**
 * @description The refusal of the account a CLI error code ({@link ClaudeStreamAction} `apiErrorCode`) means: `authentication_failed`
 * (no login, or one that expired or was revoked) → `signedOut`, `oauth_org_not_allowed` (the organization disabled Claude
 * subscription access in Claude Code) → `orgDisabled`; `null` for every other code and none.
 */
export function getClaudeAuthErrorCodeReason(code: string | null): AgentAuthErrorReason | null {
  if (code === 'authentication_failed') return 'signedOut';
  if (code === 'oauth_org_not_allowed') return 'orgDisabled';
  return null;
}

/**
 * @description Whether a non-tool-result `user` line is the
 * `--replay-user-messages` echo of a message the bot wrote. The stream also
 * carries `user` lines the CLI produced on its own, and counting one of those as
 * our echo marks a message still waiting mid-turn as taken in (live
 * `stdout.jsonl` logs): `isSynthetic` lines (a skill being loaded, the summary
 * that opens a compacted session, `isReplay:false`), a sub-agent's own prompt
 * and markers (`parent_tool_use_id` set), a replayed background-task
 * notification (`origin` set), and the marker of an interrupted turn
 * ({@link checkIsInterruptMarker}). Only POSITIVE evidence excludes a line, so a CLI
 * that stamps none of these fields keeps counting every echo rather than none.
 */
function checkIsOwnInputEcho(msg: Record<string, unknown>): boolean {
  return msg.parent_tool_use_id == null
    && msg.isSynthetic !== true
    && msg.isReplay !== false
    && msg.origin === undefined
    && !checkIsInterruptMarker(msg);
}

/** How a `result`'s `terminal_reason` begins when an interrupt ended the turn: `aborted_streaming`, or `aborted_tools` in the middle of a tool (2.1.358). */
const interruptedTerminalReasonPrefix = 'aborted';

/**
 * @description Whether a `user` line is the CLI's own `[Request interrupted by user]`. It carries none of the fields that tell the
 * other lines of the CLI's own (measured on 2.1.358), so its text does: a text BLOCK and no `isReplay`, where our echo is a plain
 * string with `isReplay: true` — a message in which a person quotes the marker stays an echo. Counted as one, it was taken for the
 * message written right after the interrupt, which the aborted turn's `result`, 2 ms later, then dropped from the queue.
 */
function checkIsInterruptMarker(msg: Record<string, unknown>): boolean {
  const content = checkIsRecord(msg.message) ? msg.message.content : undefined;
  return msg.isReplay !== true
    && Array.isArray(content)
    && content.some((block) => checkIsRecord(block) && block.type === 'text' && typeof block.text === 'string' && block.text.startsWith(interruptMarkerPrefix));
}

/**
 * @description The token accounting of one turn, from `result.usage` — or, when
 * that is all zero, the sum of the result's per-model `modelUsage` entries: a
 * `/compact` turn's result reports its summary call only there (probe
 * 2026-10-05). The cache fields are the cross-process prompt-cache proof: a
 * resumed process whose `cacheReadTokens` covers the context read the previous
 * process's cache.
 */
export interface ClaudeTurnUsage {
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

/** Read a non-negative integer field, defaulting an ABSENT field to 0 and
 *  rejecting any other shape (`null`). */
function readTokenCount(rec: Record<string, unknown>, key: string): number | null {
  const value = rec[key];
  if (value === undefined) return 0;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
}

/** Parse `result.usage`; `null` when absent or when any present count is malformed
 *  (a half-read accounting would mislead the cache check — better no line). */
function readResultUsage(usage: unknown): ClaudeTurnUsage | null {
  if (!checkIsRecord(usage)) return null;
  const inputTokens = readTokenCount(usage, 'input_tokens');
  const cacheReadTokens = readTokenCount(usage, 'cache_read_input_tokens');
  const cacheWriteTokens = readTokenCount(usage, 'cache_creation_input_tokens');
  const outputTokens = readTokenCount(usage, 'output_tokens');
  if (inputTokens === null || cacheReadTokens === null || cacheWriteTokens === null || outputTokens === null) return null;
  return { inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens };
}

/** The turn's total over `result.modelUsage` (one entry per model used); `null` when absent or any entry is malformed. */
function readModelUsageTotal(modelUsage: unknown): ClaudeTurnUsage | null {
  if (!checkIsRecord(modelUsage)) return null;
  const total: ClaudeTurnUsage = { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0 };
  for (const entry of Object.values(modelUsage)) {
    if (!checkIsRecord(entry)) return null;
    const inputTokens = readTokenCount(entry, 'inputTokens');
    const cacheReadTokens = readTokenCount(entry, 'cacheReadInputTokens');
    const cacheWriteTokens = readTokenCount(entry, 'cacheCreationInputTokens');
    const outputTokens = readTokenCount(entry, 'outputTokens');
    if (inputTokens === null || cacheReadTokens === null || cacheWriteTokens === null || outputTokens === null) return null;
    total.inputTokens += inputTokens;
    total.cacheReadTokens += cacheReadTokens;
    total.cacheWriteTokens += cacheWriteTokens;
    total.outputTokens += outputTokens;
  }
  return total;
}

function checkIsZeroUsage(usage: ClaudeTurnUsage): boolean {
  return usage.inputTokens === 0 && usage.cacheReadTokens === 0 && usage.cacheWriteTokens === 0 && usage.outputTokens === 0;
}

/** The turn's accounting: `result.usage`, or the `modelUsage` total when `usage` is all zero (a `/compact` turn). */
function readTurnUsage(usage: unknown, modelUsage: unknown): ClaudeTurnUsage | null {
  const resultUsage = readResultUsage(usage);
  if (resultUsage === null || !checkIsZeroUsage(resultUsage)) return resultUsage;
  return readModelUsageTotal(modelUsage) ?? resultUsage;
}

/**
 * @description Whether a turn's terminal `result` is a real model answer: it ended with no error and the model produced tokens (a turn
 * that ran only a local command, or a refused request, reports none). The one reading of «the login works» the bot trusts to end an
 * account's refusal (`getClaudeAuthRefusalEnd`).
 */
export function checkIsModelAnswerTurnEnd(turnEnd: { isError: boolean; usage: ClaudeTurnUsage | null }): boolean {
  return !turnEnd.isError && turnEnd.usage !== null && turnEnd.usage.outputTokens > 0;
}

/** @name ClaudeBackgroundTask @description One entry of the CLI's background-task list: its id and the description the agent gave it. */
export interface ClaudeBackgroundTask {
  taskId: string;
  description: string;
}

/** The entries of a `background_tasks_changed` frame's `tasks` list; an entry
 *  without a string id is skipped (it cannot be matched to anything). */
function readBackgroundTasks(tasks: unknown): ClaudeBackgroundTask[] {
  if (!Array.isArray(tasks)) return [];
  const backgroundTasks: ClaudeBackgroundTask[] = [];
  for (const task of tasks) {
    if (checkIsRecord(task) && typeof task.task_id === 'string') {
      backgroundTasks.push({ taskId: task.task_id, description: readString(task, 'description') ?? '' });
    }
  }
  return backgroundTasks;
}

/** `system/session_state_changed` states that mean a turn runs (`requires_action`: it waits on a permission or question). */
const turnRunningSessionStates: readonly string[] = ['running', 'requires_action'];

/** The `command_lifecycle` wakeup sources of a session-only job firing (probed live on 2.1.310). */
const wakeupSourcesByFrameValue: Readonly<Record<string, ScheduledWakeupSource>> = { schedule_wakeup: 'cron', loop_wakeup: 'loop' };

/** Read a non-negative finite dollar amount, or null (absent or malformed — no figure beats a wrong one). */
function readCostUsd(rec: Record<string, unknown>, key: string): number | null {
  const value = rec[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

/** Read a string field, or null. */
function readString(rec: Record<string, unknown>, key: string): string | null {
  const value = rec[key];
  return typeof value === 'string' ? value : null;
}

/** Concatenate the text of a tool_result `content` (string, or array of
 *  `{type:'text',text}` / `{type:'tool_result'…}` blocks). */
function extractToolResultOutput(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') { parts.push(block); continue; }
    if (checkIsRecord(block) && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('');
}

/**
 * @description The `thinking_display` a `stream_event` frame carries when the model narrates its work to the user in thinking
 * blocks (measured on Claude Code 2.1.304, Opus 5.5: the real reasoning block streams no text, the narration block streams the
 * sentences the user is meant to read — the CLI's own transcript keeps them as `thinking` too).
 */
export const claudeNarrationThinkingDisplay = 'updates';

/** The `task_type` of a task that is a sub-agent (a background command's is `local_bash`). */
const subagentTaskType = 'local_agent';

/**
 * The messages a sub-agent writes itself. `parent_tool_use_id` alone does not make a message a sub-agent's: the `tool_progress` heartbeat of
 * any tool that runs over 30 s carries the id of that tool's own call there.
 */
const subagentMessageTypes: readonly string[] = ['assistant', 'user', 'stream_event'];

/**
 * @description Map ONE parsed stream-json message to zero or more
 * {@link ClaudeStreamAction}s. Pure: no accumulation, no timers, no IO. An
 * unrecognized / uninteresting message (status, thinking_tokens, message_start,
 * content_block_start/stop, …) yields `[]`.
 */
export function classifyClaudeStreamMessage(msg: Record<string, unknown>): ClaudeStreamAction[] {
  const subagentActivity = getSubagentActivity(msg);
  const actions = getMessageActions(msg);
  return subagentActivity === null ? actions : [subagentActivity, ...actions];
}

/** @description The sub-agent a message shows at work: the one it starts, or the one that wrote it. `null`: no sub-agent's message. */
function getSubagentActivity(msg: Record<string, unknown>): Extract<ClaudeStreamAction, { kind: 'subagentActive' }> | null {
  if (msg.type === 'system' && msg.subtype === 'task_started') {
    const startedToolUseId = readString(msg, 'tool_use_id');
    if (msg.task_type !== subagentTaskType || startedToolUseId === null) return null;
    return { kind: 'subagentActive', toolUseId: startedToolUseId, taskId: readString(msg, 'task_id'), title: readString(msg, 'description') };
  }
  if (typeof msg.type !== 'string' || !subagentMessageTypes.includes(msg.type)) return null;
  const parentToolUseId = readString(msg, 'parent_tool_use_id');
  return parentToolUseId === null ? null : { kind: 'subagentActive', toolUseId: parentToolUseId, taskId: null, title: readString(msg, 'task_description') };
}

/** What a message says besides which sub-agent works. */
function getMessageActions(msg: Record<string, unknown>): ClaudeStreamAction[] {
  const type = msg.type;
  const isSubagent = msg.parent_tool_use_id != null;

  if (type === 'system' && msg.subtype === 'init') {
    return [{
      kind: 'init',
      sessionId: readString(msg, 'session_id'),
      model: readString(msg, 'model'),
      apiKeySource: readString(msg, 'apiKeySource'),
      claudeCodeVersion: readString(msg, 'claude_code_version'),
    }];
  }

  if (type === 'system' && msg.subtype === 'background_tasks_changed') {
    return [{ kind: 'backgroundTasks', tasks: readBackgroundTasks(msg.tasks) }];
  }

  if (type === 'system' && msg.subtype === 'task_notification') {
    const taskId = readString(msg, 'task_id');
    return taskId === null ? [] : [{ kind: 'taskNotification', taskId, toolUseId: readString(msg, 'tool_use_id') }];
  }

  if (type === 'system' && msg.subtype === 'session_state_changed') {
    const sessionState = readString(msg, 'state');
    return sessionState !== null && turnRunningSessionStates.includes(sessionState) ? [{ kind: 'turnStarted', wakeupSource: null }] : [];
  }

  if (type === 'command_lifecycle') {
    const wakeupSource = typeof msg.wakeup_source === 'string' ? wakeupSourcesByFrameValue[msg.wakeup_source] : undefined;
    return msg.state === 'started' && wakeupSource !== undefined ? [{ kind: 'turnStarted', wakeupSource }] : [];
  }

  if (type === 'system' && msg.subtype === 'status') {
    // A `/compact` turn reports its outcome on a status frame carrying
    // `compact_result` (e.g. "success") and, on failure, `compact_error`. Every
    // other status frame (a plain `status` string) is not interesting.
    if ('compact_result' in msg || 'compact_error' in msg) {
      return [{ kind: 'compactStatus', result: readString(msg, 'compact_result'), error: readString(msg, 'compact_error') }];
    }
    return [];
  }

  if (type === 'system' && msg.subtype === 'compact_boundary') {
    const meta = checkIsRecord(msg.compact_metadata) ? msg.compact_metadata : {};
    return [{
      kind: 'compactBoundary',
      trigger: readString(meta, 'trigger'),
      preTokens: typeof meta.pre_tokens === 'number' ? meta.pre_tokens : null,
      postTokens: typeof meta.post_tokens === 'number' ? meta.post_tokens : null,
    }];
  }

  if (type === 'system' && msg.subtype === 'api_retry') {
    // The retry carries an `error` description (documented category enum + text).
    const text = readString(msg, 'error') ?? readString(msg, 'message') ?? JSON.stringify(msg);
    return [{ kind: 'apiRetry', text }];
  }

  if (type === 'rate_limit_event') {
    const info = checkIsRecord(msg.rate_limit_info) ? msg.rate_limit_info : {};
    // `resetsAt` is epoch SECONDS on the frame (measured 2026-10: `1791202200`).
    const readResetMs = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) ? value * 1000 : null);
    const windows: Array<{ name: string; utilization: number; resetsAtMs: number | null }> = [];
    if (checkIsRecord(info.unifiedWindows)) {
      for (const [name, window] of Object.entries(info.unifiedWindows)) {
        if (!checkIsRecord(window) || typeof window.utilization !== 'number') continue;
        windows.push({ name, utilization: window.utilization, resetsAtMs: readResetMs(window.resetsAt) });
      }
    }
    return [{
      kind: 'rateLimit',
      rateLimitType: readString(info, 'rateLimitType'),
      utilization: typeof info.utilization === 'number' ? info.utilization : null,
      status: readString(info, 'status'),
      resetsAtMs: readResetMs(info.resetsAt),
      windows,
    }];
  }

  if (type === 'stream_event') {
    const event = checkIsRecord(msg.event) ? msg.event : null;
    if (!event || event.type !== 'content_block_delta') return [];
    const delta = checkIsRecord(event.delta) ? event.delta : null;
    if (!delta) return [];
    if (delta.type === 'text_delta' && typeof delta.text === 'string') {
      return delta.text ? [{ kind: 'textDelta', text: delta.text, isSubagent }] : [];
    }
    if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') {
      if (!delta.thinking) return [];
      // Under the `updates` display the reasoning itself never streams (its block stays empty); the only thinking text that arrives
      // is the model's narration to the user (what it found, what it does next), written just before a tool call such as a question.
      // It is answer text: shown as thinking, it would sit behind the thinking display and never reach the user.
      if (msg.thinking_display === claudeNarrationThinkingDisplay) return [{ kind: 'textDelta', text: delta.thinking, isSubagent }];
      return [{ kind: 'thinkingDelta', text: delta.thinking, isSubagent }];
    }
    return [];
  }

  if (type === 'assistant') {
    // The settled assistant message. Text/thinking already streamed via deltas;
    // here we only surface tool_use blocks (transient tool status).
    const message = checkIsRecord(msg.message) ? msg.message : null;
    const content = message && Array.isArray(message.content) ? message.content : [];
    const actions: ClaudeStreamAction[] = [];
    for (const block of content) {
      if (!checkIsRecord(block)) continue;
      if (block.type === 'tool_use' && typeof block.name === 'string' && typeof block.id === 'string') {
        actions.push({ kind: 'toolUse', tool: block.name, toolUseId: block.id, isSubagent });
      }
    }
    // A sub-agent's API error is its own; only the main thread's ends the turn the bot answers for.
    const errorCode = readString(msg, 'error');
    if (errorCode && !isSubagent) actions.push({ kind: 'apiErrorCode', code: errorCode });
    return actions;
  }

  if (type === 'user') {
    // Either a `--replay-user-messages` echo OR a tool_result fed back to the model.
    const message = checkIsRecord(msg.message) ? msg.message : null;
    const content = message ? message.content : undefined;
    if (Array.isArray(content)) {
      const actions: ClaudeStreamAction[] = [];
      for (const block of content) {
        if (checkIsRecord(block) && block.type === 'tool_result' && typeof block.tool_use_id === 'string') {
          // `is_error`: the tool failed (an MCP tool's `isError` result too) — a send that failed put nothing in front of the user.
          actions.push({ kind: 'toolResult', toolUseId: block.tool_use_id, output: extractToolResultOutput(block.content), isSubagent, isError: block.is_error === true });
        }
      }
      if (actions.length > 0) return actions;
    }
    return checkIsOwnInputEcho(msg) ? [{ kind: 'userEcho', text: typeof content === 'string' ? content : null }] : [];
  }

  if (type === 'result') {
    return [{
      kind: 'turnEnd',
      isError: msg.is_error === true,
      isInterrupted: readString(msg, 'terminal_reason')?.startsWith(interruptedTerminalReasonPrefix) ?? null,
      errorText: readString(msg, 'api_error_status') ?? (msg.is_error === true ? (readString(msg, 'result') ?? 'API error') : null),
      resultText: readString(msg, 'result'),
      usage: readTurnUsage(msg.usage, msg.modelUsage),
      totalCostUsd: readCostUsd(msg, 'total_cost_usd'),
    }];
  }

  if (type === 'control_request') {
    const request = checkIsRecord(msg.request) ? msg.request : null;
    const requestId = readString(msg, 'request_id');
    const subtype = request ? readString(request, 'subtype') : null;
    if (!request || !requestId || !subtype) return [];
    const action: Extract<ClaudeStreamAction, { kind: 'controlRequest' }> = { kind: 'controlRequest', requestId, subtype };
    const toolName = readString(request, 'tool_name');
    if (toolName) action.toolName = toolName;
    if (checkIsRecord(request.input)) action.input = request.input;
    const toolUseId = readString(request, 'tool_use_id');
    if (toolUseId) action.toolUseId = toolUseId;
    const dialogKind = readString(request, 'dialog_kind');
    if (dialogKind) action.dialogKind = dialogKind;
    return [action];
  }

  if (type === 'control_response') {
    // Measured shape: `{response:{subtype:'success'|'error', request_id,
    // response?:{…}}}` — the OUTER `response` carries the verdict + the id to
    // match, the INNER one the returned record (present for `mcp_status`,
    // ABSENT for a plain `mcp_reconnect` ack). Without a `request_id` the frame
    // cannot be matched to the request it answers, so it is not actionable —
    // same defensive rule as the `control_request` branch above.
    const response = checkIsRecord(msg.response) ? msg.response : null;
    const requestId = response ? readString(response, 'request_id') : null;
    if (!response || !requestId) return [];
    return [{
      kind: 'controlResponse',
      requestId,
      isSuccess: readString(response, 'subtype') === 'success',
      payload: checkIsRecord(response.response) ? response.response : null,
    }];
  }

  return [];
}

/** The `response` payload of a `can_use_tool` control_response (allow / deny). */
export type CanUseToolResponse =
  | { behavior: 'allow'; updatedInput: Record<string, unknown>; toolUseID?: string }
  | { behavior: 'deny'; message: string; toolUseID?: string };

/**
 * @description Build the `allow` body of a `can_use_tool` control_response.
 *
 * The CLI's control-response schema REQUIRES `updatedInput` to be a record on an
 * allow — omit it and the CLI rejects the whole response ("Tool permission
 * request failed: ZodError"), which silently blocks the tool it was meant to
 * permit. This builder makes that field impossible to forget: `input` is echoed
 * unchanged (`{}` when the request carried none). Used for the generic auto-allow
 * of ordinary tools and for the empty-question fast-path.
 */
export function buildCanUseToolAllow(input: Record<string, unknown> | undefined, toolUseId: string | undefined): CanUseToolResponse {
  const response: CanUseToolResponse = { behavior: 'allow', updatedInput: input ?? {} };
  if (toolUseId) response.toolUseID = toolUseId;
  return response;
}

/** Build the `deny` body of a `can_use_tool` control_response (schema requires
 *  `message`). Used when the user declines / abandons an AskUserQuestion. */
export function buildCanUseToolDeny(message: string, toolUseId: string | undefined): CanUseToolResponse {
  const response: CanUseToolResponse = { behavior: 'deny', message };
  if (toolUseId) response.toolUseID = toolUseId;
  return response;
}
