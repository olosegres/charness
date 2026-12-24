/**
 * @description What one topic's OpenCode 2 conversation shows: the events of its session (and of its sub-agents, `isChild`)
 * turned into the bot's `output`, `status`, `thinking` and `toolResult` events, gathered and worded as OpenCode 1's are
 * (`utils/openCodeRenderRules.ts`).
 *
 *   • text: the deltas of one assistant message share one growing Telegram message (every tail after the first is a
 *     continuation); `session.text.ended` carries the whole part, so deltas the stream dropped are filled from it;
 *   • reasoning: live frames, then one `done` at the first text, tool call or step end;
 *   • a tool: `🔄` when its input starts, `🔧` when it is called, `✅` / `❌` at its end, its output once;
 *   • a sub-agent: its text and tool lines only under `/subagent full`, its reasoning never.
 */

import * as path from 'node:path';
import type { OutboundHints } from '../platform/outbound';
import type { DisplayVerbosityMode, ThinkingEvent, ToolResultEvent } from '../types';
import { getOpenCodeErrorMessage, redactOpenCodeCredentials } from '../utils/openCodeErrorText';
import { buildOpenCodeToolStatusText, reasoningLiveEmitMs, sseOutputBatchMs, statusDebounceMs } from '../utils/openCodeRenderRules';
import { getShortenedText } from '../utils/reminderWizard';
import { buildDelegatingStatusText, getSubagentPartAction } from '../utils/subagentRender';
import type { OpenCodeV2BotEvent } from './events';

/** OpenCode 2's own tool names the rendering treats apart. */
const subagentToolName = 'subagent';
const executeToolName = 'execute';
/** How much of a command or an address a tool line shows. */
const toolSummaryMaxLength = 80;

export interface OpenCodeV2TurnRendererOptions {
  /** The session's folder: a tool's path inside it is shown relative to it. */
  workDir: string;
  emitOutput: (text: string, meta: OutboundHints) => void;
  emitStatus: (text: string) => void;
  emitThinking: (event: ThinkingEvent) => void;
  emitToolResult: (event: ToolResultEvent) => void;
  getSubagentMode: () => DisplayVerbosityMode;
  /** Build a text in the topic's language. */
  translate: <TResult>(build: () => TResult) => TResult;
}

/** The text of one assistant message that is being shown, and how much of it has been sent. */
interface ResponseBuffer {
  messageId: string;
  text: string;
  sentLength: number;
  timer: NodeJS.Timeout | null;
}

interface ToolCall {
  name: string;
  title: string | null;
}

function createResponseBuffer(): ResponseBuffer {
  return { messageId: '', text: '', sentLength: 0, timer: null };
}

function getPartKey(sessionId: string, messageId: string, ordinal: number): string {
  return `${sessionId}:${messageId}:${ordinal}`;
}

function getCommonPrefixLength(first: string, second: string): number {
  let length = 0;
  while (length < first.length && first[length] === second[length]) length += 1;
  return length;
}

function getInputString(input: unknown, name: string): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const value: unknown = Reflect.get(input, name);
  return typeof value === 'string' && value.trim() ? value : null;
}

/** @description A command's first line, an address, a query or a skill's id: short, its credentials redacted. */
function getInputSummary(input: unknown): string | null {
  const value = getInputString(input, 'command') ?? getInputString(input, 'url') ?? getInputString(input, 'query') ?? getInputString(input, 'id');
  if (value === null) return null;
  const [firstLine] = value.trim().split('\n');
  // Redacted before the cut, so a cut never leaves the head of a secret.
  return getShortenedText(redactOpenCodeCredentials(firstLine), toolSummaryMaxLength);
}

/** @description The `<server>.<tool>` lines of the calls an `execute` program made (`metadata.toolCalls`). */
function getNestedCallLines(metadata: unknown): string[] {
  if (typeof metadata !== 'object' || metadata === null) return [];
  const calls: unknown = Reflect.get(metadata, 'toolCalls');
  if (!Array.isArray(calls)) return [];
  return calls.map((call: unknown) => getInputString(call, 'tool')).filter((name): name is string => name !== null);
}

export class OpenCodeV2TurnRenderer {
  private readonly response = createResponseBuffer();
  private readonly childResponse = createResponseBuffer();
  /** What the deltas of each open text part have brought. */
  private readonly textParts = new Map<string, string>();
  private readonly toolCalls = new Map<string, ToolCall>();
  private reasoningText = '';
  private reasoningStartedAt: number | null = null;
  private reasoningTimer: NodeJS.Timeout | null = null;
  private pendingStatus: string | null = null;
  private statusTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: OpenCodeV2TurnRendererOptions) {}

  handle(event: OpenCodeV2BotEvent, isChild: boolean): void {
    switch (event.kind) {
      case 'textDelta':
      case 'textEnded': {
        if (!isChild) this.endReasoning();
        else if (getSubagentPartAction(this.options.getSubagentMode(), 'text') !== 'stream') return;
        const key = getPartKey(event.sessionId, event.assistantMessageId, event.ordinal);
        const received = this.textParts.get(key) ?? '';
        const added = event.kind === 'textDelta' ? event.delta : event.text.slice(getCommonPrefixLength(received, event.text));
        if (event.kind === 'textDelta') this.textParts.set(key, received + added);
        else this.textParts.delete(key);
        if (added) this.addText(isChild ? this.childResponse : this.response, event.assistantMessageId, added, isChild);
        return;
      }
      case 'reasoningDelta':
        if (!isChild) this.addReasoning(event.delta);
        return;
      case 'reasoningEnded': {
        if (isChild) return;
        // The whole part: what the dropped deltas missed is in it.
        if (event.text.length > this.reasoningText.length) this.addReasoning(event.text.slice(this.reasoningText.length));
        this.endReasoning();
        return;
      }
      case 'toolStarted':
        this.toolCalls.set(event.callId, { name: event.name || 'tool', title: null });
        this.showToolStatus(event.callId, isChild, 'pending');
        return;
      case 'toolCalled': {
        const call = this.getToolCall(event.callId);
        call.title = this.getToolTitle(call.name, event.input);
        this.showToolStatus(event.callId, isChild, 'running');
        return;
      }
      case 'toolSucceeded': {
        const call = this.getToolCall(event.callId);
        this.showToolStatus(event.callId, isChild, 'completed');
        this.toolCalls.delete(event.callId);
        // A sub-agent's own results reach the topic through the answer it gives its parent.
        if (isChild) return;
        const nested = call.name === executeToolName ? getNestedCallLines(event.metadata) : [];
        const output = [...nested, event.text].filter((part) => part.trim()).join('\n');
        if (output) this.options.emitToolResult({ tool: call.name, output, ...(call.title === null ? {} : { title: call.title }) });
        return;
      }
      case 'toolFailed':
        this.showToolStatus(event.callId, isChild, 'error', event.error);
        this.toolCalls.delete(event.callId);
        return;
      case 'stepEnded':
        if (isChild) {
          this.emitTail(this.childResponse, true);
          return;
        }
        this.endReasoning();
        // The last step's text goes with the turn's end, as its final tail; an earlier one is complete now.
        if (event.finish !== 'stop') this.emitTail(this.response, false);
        return;
      default:
        return;
    }
  }

  /** @description The turn is over: everything held back goes out, the text's last tail marked final. */
  endTurn(): void {
    this.sendPendingStatus();
    this.endReasoning();
    this.emitTail(this.response, false, true);
    this.emitTail(this.childResponse, true);
    this.startResponse();
    this.textParts.clear();
    this.toolCalls.clear();
  }

  /** @description A sub-agent's turn is over. */
  endChildTurn(): void {
    this.emitTail(this.childResponse, true);
  }

  /** @description Send the text still gathering (before a prompt goes out). */
  flushTails(): void {
    this.emitTail(this.response, false);
    this.emitTail(this.childResponse, true);
  }

  /**
   * @description The bot is about to post to the topic: the text so far goes out ahead of it, and a tool line still held back
   * is dropped — it is of the call that posts, and would land below the post.
   */
  flushPendingOutput(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    this.pendingStatus = null;
    this.emitTail(this.response, false);
  }

  /** @description The next text starts a message of its own. */
  startResponse(): void {
    this.resetBuffer(this.response);
    this.resetBuffer(this.childResponse);
  }

  /** @description Drop everything held back: the session is being stopped. */
  dispose(): void {
    this.resetBuffer(this.response);
    this.resetBuffer(this.childResponse);
    if (this.statusTimer) clearTimeout(this.statusTimer);
    if (this.reasoningTimer) clearTimeout(this.reasoningTimer);
    this.statusTimer = null;
    this.reasoningTimer = null;
    this.pendingStatus = null;
    this.reasoningStartedAt = null;
    this.reasoningText = '';
  }

  private addText(buffer: ResponseBuffer, messageId: string, text: string, isChild: boolean): void {
    if (buffer.messageId !== messageId) {
      this.emitTail(buffer, isChild);
      this.resetBuffer(buffer);
      buffer.messageId = messageId;
    }
    buffer.text += text;
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => this.emitTail(buffer, isChild), sseOutputBatchMs);
  }

  /** The unsent tail of a buffer. A sub-agent's chunk is a message of its own; the parent's later tails continue the first. */
  private emitTail(buffer: ResponseBuffer, isChild: boolean, isFinal = false): void {
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = null;
    const tail = buffer.text.slice(buffer.sentLength);
    if (!tail.trim()) return;
    const meta: OutboundHints = isChild ? { isSubagent: true } : { isContinuation: buffer.sentLength > 0, isFinal };
    buffer.sentLength = buffer.text.length;
    this.options.emitOutput(tail, meta);
  }

  private resetBuffer(buffer: ResponseBuffer): void {
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = null;
    buffer.messageId = '';
    buffer.text = '';
    buffer.sentLength = 0;
  }

  private addReasoning(text: string): void {
    if (!text) return;
    this.reasoningStartedAt ??= Date.now();
    this.reasoningText += text;
    if (this.reasoningTimer) clearTimeout(this.reasoningTimer);
    this.reasoningTimer = setTimeout(() => {
      this.reasoningTimer = null;
      this.options.emitThinking({ phase: 'live', text: this.reasoningText });
    }, reasoningLiveEmitMs);
  }

  /** No-op when no reasoning is being shown. */
  private endReasoning(): void {
    if (this.reasoningStartedAt === null) return;
    if (this.reasoningTimer) clearTimeout(this.reasoningTimer);
    this.reasoningTimer = null;
    this.options.emitThinking({ phase: 'done', text: this.reasoningText, durationMs: Date.now() - this.reasoningStartedAt });
    this.reasoningText = '';
    this.reasoningStartedAt = null;
  }

  /** The call an event names; one whose start was dropped is just a `tool`. */
  private getToolCall(callId: string): ToolCall {
    let call = this.toolCalls.get(callId);
    if (!call) {
      call = { name: 'tool', title: null };
      this.toolCalls.set(callId, call);
    }
    return call;
  }

  /** OpenCode 2's tools give no title of their own: the line names what the call was given. */
  private getToolTitle(name: string, input: unknown): string | null {
    const described = getInputString(input, 'description');
    if (name === subagentToolName || described !== null) return described;
    const target = getInputString(input, 'path') ?? getInputString(input, 'pattern');
    if (target === null) return getInputSummary(input);
    if (!path.isAbsolute(target)) return target;
    const relative = path.relative(this.options.workDir, target);
    return relative && !relative.startsWith('..') ? relative : target;
  }

  private showToolStatus(callId: string, isChild: boolean, status: 'pending' | 'running' | 'completed' | 'error', error?: string): void {
    const call = this.getToolCall(callId);
    if (isChild && getSubagentPartAction(this.options.getSubagentMode(), 'tool') === 'ignore') return;
    // Text written before the call lands above its line.
    this.emitTail(isChild ? this.childResponse : this.response, isChild);
    const isDelegating = call.name === subagentToolName && (status === 'pending' || status === 'running');
    const text = isDelegating
      ? this.options.translate(() => buildDelegatingStatusText(call.title))
      : buildOpenCodeToolStatusText(call.name, {
        status,
        ...(call.title === null ? {} : { title: call.title }),
        ...(error === undefined ? {} : { error: getOpenCodeErrorMessage(error) }),
      });
    this.pendingStatus = text;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => this.sendPendingStatus(), statusDebounceMs);
  }

  private sendPendingStatus(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    if (this.pendingStatus !== null) this.options.emitStatus(this.pendingStatus);
    this.pendingStatus = null;
  }
}
