/**
 * @description What one topic's OpenCode 2 conversation shows: the events of its session (and of its sub-agents, `isChild`)
 * turned into the bot's `output`, `status`, `thinking` and `toolResult` events, gathered and worded as OpenCode 1's are
 * (`utils/openCodeRenderRules.ts`).
 *
 *   • text: the deltas of one assistant message share one growing Telegram message (every tail after the first is a
 *     continuation). A text or thought is shown as it streams only while nothing of it was missed: from the point where the
 *     stream dropped (from its start, when that was not seen) it is held, and its end, which carries it whole, brings the rest;
 *   • reasoning: live frames, then one `done` at the first text, tool call or step end;
 *   • a tool: `🔄` when its input starts, `🔧` when it is called, `✅` / `❌` at its end, its output once;
 *   • a sub-agent: its text and tool lines only under `/subagent full`, its reasoning never;
 *   • a compaction of the conversation: its summary streams into a message of its own, marked `isCompactionSummary` (the bot
 *     decides how much of it the topic shows); held where the stream dropped, as a text is. What was not heard of it comes
 *     with its end, or from the history when that was missed too (`showWholeSummary`);
 *   • a message whose events were missed: its whole texts that are not shown yet come from the history (`showStoredTexts`);
 *   • a text an earlier bot had shown the beginning of: its rest, once it is whole (`noteShownBeginning`).
 */

import * as path from 'node:path';
import type { OutboundHints } from '../platform/outbound';
import type { DisplayVerbosityMode, ThinkingEvent, ToolResultEvent } from '../types';
import { getCodeBlockState, getOpenCodeBlockField } from '../utils/codeBlocks';
import { checkIsAnswerTool } from '../utils/midTurnAnswerWatch';
import { getOpenCodeErrorMessage, redactOpenCodeCredentials } from '../utils/openCodeErrorText';
import { buildOpenCodeToolStatusText, reasoningLiveEmitMs, sseOutputBatchMs, statusDebounceMs } from '../utils/openCodeRenderRules';
import { getShortenedText } from '../utils/reminderWizard';
import type { AgentTextPosition } from '../utils/shownAnswers';
import { buildDelegatingStatusText, getSubagentPartAction } from '../utils/subagentRender';
import type { OpenCodeV2BotEvent } from './events';
import type { OpenCodeV2StoredText } from './history';

/** OpenCode 2's own tool names the rendering treats apart. */
const subagentToolName = 'subagent';
const executeToolName = 'execute';
/** How much of a command or an address a tool line shows. */
const toolSummaryMaxLength = 80;
/** What a title that was cut ends with (`getShortenedText`). */
const cutTitleEnd = '…';
/** Of how many messages what was shown is remembered: more than one read of the history holds. */
const seenMessagesMax = 500;

export interface OpenCodeV2TurnRendererOptions {
  /** The conversation itself. */
  sessionId: string;
  /** The session's folder: a tool's path inside it is shown relative to it. */
  workDir: string;
  emitOutput: (text: string, meta: OutboundHints) => void;
  emitStatus: (text: string) => void;
  /** The last tool line no longer holds. */
  withdrawStatus: () => void;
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
  /** Where `text` ends in the history: how much of which text of the message. Kept for the conversation's own answer. */
  end: { ordinal: number; length: number } | null;
  /** What every tail says beside being a continuation and final: a compaction's summary is marked as one. */
  hints?: OutboundHints;
}

/** The summary a running compaction writes. */
interface OpenSummary {
  id: string;
  /** Words of it were missed: the next ones wait for its end. */
  isHeld: boolean;
}

/** A text or a thought the model is still writing. */
interface OpenPart {
  /** The sub-agent that writes it; `null` for the conversation itself. */
  childId: string | null;
  messageId: string;
  kind: 'text' | 'reasoning';
  /** Its words so far, with none missing before them. */
  received: string;
  /** Some of its words were missed: the next ones wait for its end. */
  isHeld: boolean;
  /** How much of it the topic was shown before the bot restarted. */
  shownBeforeLength?: number;
}

/** A message's texts that were shown whole. One message may say the same words twice, so each time is kept. */
interface SeenMessage {
  shown: string[];
  /** Those of them the history gave: their own events may still come. */
  stored: string[];
}

interface ToolCall {
  childId: string | null;
  name: string;
  title: string | null;
  /** The calls running inside an `execute`, `<server>.<tool>`. */
  runningNested?: string[];
}

function createResponseBuffer(): ResponseBuffer {
  return { messageId: '', text: '', sentLength: 0, timer: null, end: null };
}

type PartEvent = Extract<OpenCodeV2BotEvent, { kind: 'textStarted' | 'textDelta' | 'textEnded' | 'reasoningStarted' | 'reasoningDelta' | 'reasoningEnded' }>;

function getPartKind(event: PartEvent): OpenPart['kind'] {
  return event.kind.startsWith('text') ? 'text' : 'reasoning';
}

function buildPartKey(sessionId: string, messageId: string, kind: OpenPart['kind'], ordinal: number): string {
  return `${sessionId}:${messageId}:${kind}:${ordinal}`;
}

function getPartKey(event: PartEvent): string {
  return buildPartKey(event.sessionId, event.assistantMessageId, getPartKind(event), event.ordinal);
}

function deleteEntries<TEntry>(entries: Map<string, TEntry>, checkIsDeleted: (entry: TEntry) => boolean): void {
  for (const [entryKey, entry] of entries) {
    if (checkIsDeleted(entry)) entries.delete(entryKey);
  }
}

/** Take one `text` out of `texts`; `false` when there is none. */
function takeText(texts: string[], text: string): boolean {
  const index = texts.indexOf(text);
  if (index >= 0) texts.splice(index, 1);
  return index >= 0;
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
function getNestedCallLines(metadata: unknown, status?: string): string[] {
  if (typeof metadata !== 'object' || metadata === null) return [];
  const calls: unknown = Reflect.get(metadata, 'toolCalls');
  if (!Array.isArray(calls)) return [];
  return calls
    .filter((call: unknown) => status === undefined || getInputString(call, 'status') === status)
    .map((call: unknown) => getInputString(call, 'tool'))
    .filter((name): name is string => name !== null);
}

export class OpenCodeV2TurnRenderer {
  private readonly response = createResponseBuffer();
  private readonly childResponse = createResponseBuffer();
  private readonly summaryResponse = createResponseBuffer();
  private summary: OpenSummary | null = null;
  private summaryCount = 0;
  /** The newest summary that was shown whole. */
  private shownSummary = '';
  /** The parts whose start was seen and end was not, by {@link getPartKey}. */
  private readonly openParts = new Map<string, OpenPart>();
  private readonly toolCalls = new Map<string, ToolCall>();
  /** The conversation's own messages this process has seen. */
  private readonly seenMessages = new Map<string, SeenMessage>();
  private reasoningText = '';
  private reasoningStartedAt: number | null = null;
  private reasoningTimer: NodeJS.Timeout | null = null;
  private pendingStatus: string | null = null;
  /** Whether the latest tool line, held back or shown, is the «❌» of a send tool: a send that delivers takes it back. */
  private isSendFailureLatestStatus = false;
  private statusTimer: NodeJS.Timeout | null = null;

  constructor(private readonly options: OpenCodeV2TurnRendererOptions) {}

  handle(event: Exclude<OpenCodeV2BotEvent, { kind: 'serverConnected' }>, isChild: boolean): void {
    const childId = isChild ? event.sessionId : null;
    switch (event.kind) {
      case 'textStarted':
      case 'textDelta':
      case 'textEnded': {
        if (!isChild) this.endReasoning();
        const part = this.openParts.get(getPartKey(event));
        const isShown = !isChild || getSubagentPartAction(this.options.getSubagentMode(), 'text') === 'stream';
        const added = this.takePartWords(event, childId, isShown);
        if (!added) return;
        if (isChild) {
          this.addText(this.childResponse, event.assistantMessageId, added, true);
        } else if (event.kind === 'textEnded' && part?.shownBeforeLength) {
          this.emitRest(event.assistantMessageId, event, part.shownBeforeLength);
        } else {
          const length = event.kind === 'textEnded' ? event.text.length : part?.received.length ?? 0;
          this.addText(this.response, event.assistantMessageId, added, false, { ordinal: event.ordinal, length });
        }
        return;
      }
      case 'reasoningStarted':
      case 'reasoningDelta':
      case 'reasoningEnded':
        if (isChild) return;
        this.addReasoning(this.takePartWords(event, childId, true));
        if (event.kind === 'reasoningEnded') this.endReasoning();
        return;
      case 'toolStarted':
        this.toolCalls.set(event.callId, { childId, name: event.name || 'tool', title: null });
        this.showToolStatus(event.callId, childId, 'pending');
        return;
      case 'toolCalled': {
        const call = this.getToolCall(event.callId, childId);
        call.title = this.getToolTitle(call.name, event.input);
        this.showToolStatus(event.callId, childId, 'running');
        return;
      }
      case 'toolProgress': {
        const call = this.toolCalls.get(event.callId);
        if (call?.name === executeToolName) call.runningNested = getNestedCallLines(event.metadata, 'running');
        return;
      }
      case 'toolSucceeded': {
        const call = this.getToolCall(event.callId, childId);
        this.showToolStatus(event.callId, childId, 'completed');
        this.toolCalls.delete(event.callId);
        // A sub-agent's own results reach the topic through the answer it gives its parent.
        if (isChild) return;
        const nested = call.name === executeToolName ? getNestedCallLines(event.metadata) : [];
        const output = [...nested, event.text].filter((part) => part.trim()).join('\n');
        if (output) this.options.emitToolResult({ tool: call.name, output, ...(call.title === null ? {} : { title: call.title }) });
        return;
      }
      case 'toolFailed':
        this.showToolStatus(event.callId, childId, 'error', event.error);
        this.toolCalls.delete(event.callId);
        return;
      case 'compactionDelta':
        if (isChild || !this.summary || this.summary.isHeld) return;
        this.addText(this.summaryResponse, this.summary.id, event.text, false);
        return;
      case 'compactionFailed':
        // What is still gathering of a summary that was never made goes nowhere.
        if (isChild) return;
        this.summary = null;
        this.resetBuffer(this.summaryResponse);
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

  /** @description A compaction of the conversation began; `isBotIssued`: the bot asked for it. */
  startCompactionSummary(isBotIssued: boolean): void {
    // The words said before it stay above it, and what is said after it starts a message of its own.
    this.emitTail(this.response, false);
    this.resetBuffer(this.response);
    this.endCompactionSummary();
    this.summaryCount += 1;
    const id = `compaction-${this.summaryCount}`;
    this.summary = { id, isHeld: false };
    this.summaryResponse.hints = { isCompactionSummary: true, compactionSummaryMessageId: id, isBotIssuedCompaction: isBotIssued };
  }

  /**
   * @description A compaction is over: what the topic has not got of its summary goes out. With its start missed too (a restarted
   * bot, a dropped stream) the whole of it does; `isBotIssued` is for that one.
   */
  showWholeSummary(text: string, isBotIssued: boolean): void {
    // Told by the event and by the history.
    if (!this.summary && text === this.shownSummary) return;
    // One whose end was missed may be an older one.
    if (!this.summary || (this.summary.isHeld && !text.startsWith(this.summaryResponse.text))) this.startCompactionSummary(isBotIssued);
    if (!this.summary) return;
    this.addText(this.summaryResponse, this.summary.id, text.slice(getCommonPrefixLength(this.summaryResponse.text, text)), false);
    this.shownSummary = text;
    this.endCompactionSummary();
  }

  private endCompactionSummary(): void {
    this.emitTail(this.summaryResponse, false, true);
    this.resetBuffer(this.summaryResponse);
    this.summary = null;
  }

  checkIsSeen(messageId: string): boolean {
    return this.seenMessages.has(messageId);
  }

  /** @description A message of the conversation began. */
  noteMessage(messageId: string): void {
    this.getSeenMessage(messageId);
  }

  private getSeenMessage(messageId: string): SeenMessage {
    let seen = this.seenMessages.get(messageId);
    if (!seen) {
      seen = { shown: [], stored: [] };
      this.seenMessages.set(messageId, seen);
      const [oldest] = this.seenMessages.keys();
      if (this.seenMessages.size > seenMessagesMax) this.seenMessages.delete(oldest);
    }
    return seen;
  }

  /** @description Count a stored message's whole texts as shown; returns those that were not yet. */
  noteStoredTexts(messageId: string, texts: readonly OpenCodeV2StoredText[]): OpenCodeV2StoredText[] {
    const seen = this.getSeenMessage(messageId);
    const known = [...seen.shown];
    const added = texts.filter(({ text }) => !takeText(known, text));
    const addedTexts = added.map(({ text }) => text);
    seen.shown.push(...addedTexts);
    seen.stored.push(...addedTexts);
    return added;
  }

  /**
   * @description The topic was shown the first `length` characters of a text before the bot restarted. Its rest goes out once the text is
   * whole, from its end or from the history: what the stream brings of it before that would leave a gap.
   */
  noteShownBeginning(messageId: string, ordinal: number, length: number): void {
    if (length === 0) return;
    const part: OpenPart = { childId: null, messageId, kind: 'text', received: '', isHeld: true, shownBeforeLength: length };
    this.openParts.set(buildPartKey(this.options.sessionId, messageId, 'text', ordinal), part);
  }

  /** The rest of a whole text behind the `shownLength` characters an earlier bot showed. */
  private emitRest(messageId: string, { ordinal, text }: OpenCodeV2StoredText, shownLength: number): void {
    this.emitTail(this.response, false);
    this.resetBuffer(this.response);
    const rest = text.slice(shownLength);
    if (!rest.trim()) return;
    // What the message says next goes on behind it.
    Object.assign(this.response, { messageId, text, sentLength: text.length });
    const position = this.getPosition(messageId, { ordinal, length: text.length });
    this.options.emitOutput(rest, { isContinuation: true, isFinal: false, textShownBefore: text.slice(0, shownLength), position });
  }

  private getPosition(messageId: string, { ordinal, length }: { ordinal: number; length: number }): AgentTextPosition {
    return { sessionId: this.options.sessionId, messageId, partId: ordinal.toString(), length };
  }

  /** @description What of a stored message's whole texts the topic has not got yet goes out. */
  showStoredTexts(messageId: string, texts: readonly OpenCodeV2StoredText[]): void {
    for (const stored of this.noteStoredTexts(messageId, texts)) {
      const { ordinal, text } = stored;
      // A part cut by the gap showed its first words.
      const part = this.openParts.get(buildPartKey(this.options.sessionId, messageId, 'text', ordinal));
      const { received, shownBeforeLength } = part ?? { received: '' };
      if (part) {
        part.received = text;
        part.isHeld = true;
        part.shownBeforeLength = undefined;
      }
      if (shownBeforeLength) this.emitRest(messageId, stored, shownBeforeLength);
      else if (text.length > received.length) this.addText(this.response, messageId, text.slice(received.length), false, { ordinal, length: text.length });
    }
  }

  /** @description Events may have been missed: what follows of the parts under way waits for their ends. */
  noteStreamGap(): void {
    for (const part of this.openParts.values()) part.isHeld = true;
    if (this.summary) this.summary.isHeld = true;
  }

  /** @description The turn is over: everything held back goes out, the text's last tail marked final. A sub-agent may go on. */
  endTurn(): void {
    this.sendPendingStatus();
    this.endReasoning();
    this.emitTail(this.response, false, true);
    this.emitTail(this.childResponse, true);
    this.startResponse();
    // A turn may end with a compaction's end unheard. After a gap the rest of the summary may still come.
    if (this.summary?.isHeld) this.emitTail(this.summaryResponse, false);
    else this.endCompactionSummary();
    // One whose end went past the bot is still to come from the history.
    deleteEntries(this.openParts, (part) => part.childId === null && !part.shownBeforeLength);
    deleteEntries(this.toolCalls, (call) => call.childId === null);
  }

  /** @description A sub-agent's turn is over. */
  endChildTurn(childId: string): void {
    this.emitTail(this.childResponse, true);
    deleteEntries(this.openParts, (part) => part.childId === childId);
    deleteEntries(this.toolCalls, (call) => call.childId === childId);
  }

  /** @description The tool calls under way, a sub-agent's too: their names, and those of the calls running inside `execute`. */
  listRunningToolNames(): { direct: string[]; nested: string[] } {
    const calls = [...this.toolCalls.values()];
    return { direct: calls.map((call) => call.name), nested: calls.flatMap((call) => call.runningNested ?? []) };
  }

  /** @description Send the text still gathering (before a prompt goes out). */
  flushTails(): void {
    this.emitTail(this.response, false);
    this.emitTail(this.childResponse, true);
    this.emitTail(this.summaryResponse, false);
  }

  /**
   * @description The bot is about to post to the topic: the text so far goes out ahead of it, and a tool line still held back
   * is dropped — it is older than the post, and would land below it.
   */
  flushPendingOutput(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    this.pendingStatus = null;
    this.emitTail(this.response, false);
    this.emitTail(this.summaryResponse, false);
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
    this.resetBuffer(this.summaryResponse);
    this.summary = null;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    if (this.reasoningTimer) clearTimeout(this.reasoningTimer);
    this.statusTimer = null;
    this.reasoningTimer = null;
    this.pendingStatus = null;
    this.reasoningStartedAt = null;
    this.reasoningText = '';
  }

  /** What an event adds to what is shown of its part. Words that are not shown are missing from it like lost ones. */
  private takePartWords(event: PartEvent, childId: string | null, isShown: boolean): string {
    const partKey = getPartKey(event);
    const part = this.openParts.get(partKey);
    switch (event.kind) {
      case 'textStarted':
      case 'reasoningStarted':
        this.openParts.set(partKey, { childId, messageId: event.assistantMessageId, kind: getPartKind(event), received: '', isHeld: false });
        return '';
      case 'textDelta':
      case 'reasoningDelta':
        if (part && !isShown) part.isHeld = true;
        if (!part || part.isHeld) return '';
        part.received += event.delta;
        return event.delta;
      case 'textEnded':
      case 'reasoningEnded': {
        this.openParts.delete(partKey);
        const received = part?.received ?? '';
        if (!isShown) return '';
        if (event.kind === 'textEnded' && childId === null) {
          const seen = this.getSeenMessage(event.assistantMessageId);
          // Already brought from the history, unless all its words were seen coming.
          if ((!part || part.isHeld) && takeText(seen.stored, event.text)) return '';
          seen.shown.push(event.text);
        }
        return event.text.slice(getCommonPrefixLength(received, event.text));
      }
    }
  }

  private addText(buffer: ResponseBuffer, messageId: string, text: string, isChild: boolean, end: ResponseBuffer['end'] = null): void {
    if (buffer.messageId !== messageId) {
      this.emitTail(buffer, isChild);
      this.resetBuffer(buffer);
      buffer.messageId = messageId;
    }
    buffer.text += text;
    buffer.end = end;
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = setTimeout(() => this.emitTail(buffer, isChild), sseOutputBatchMs);
  }

  /** The unsent tail of a buffer. A sub-agent's chunk is a message of its own; the parent's later tails continue the first. */
  private emitTail(buffer: ResponseBuffer, isChild: boolean, isFinal = false): void {
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = null;
    const tail = buffer.text.slice(buffer.sentLength);
    if (!tail.trim()) return;
    const meta: OutboundHints = isChild ? { isSubagent: true } : {
      ...buffer.hints, isContinuation: buffer.sentLength > 0, isFinal, ...getOpenCodeBlockField(getCodeBlockState(buffer.text.slice(0, buffer.sentLength))),
    };
    if (buffer.end) meta.position = this.getPosition(buffer.messageId, buffer.end);
    buffer.sentLength = buffer.text.length;
    this.options.emitOutput(tail, meta);
  }

  private resetBuffer(buffer: ResponseBuffer): void {
    if (buffer.timer) clearTimeout(buffer.timer);
    buffer.timer = null;
    buffer.messageId = '';
    buffer.text = '';
    buffer.sentLength = 0;
    buffer.end = null;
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
  private getToolCall(callId: string, childId: string | null): ToolCall {
    let call = this.toolCalls.get(callId);
    if (!call) {
      call = { childId, name: 'tool', title: null };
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

  private showToolStatus(callId: string, childId: string | null, status: 'pending' | 'running' | 'completed' | 'error', error?: string): void {
    const isChild = childId !== null;
    const call = this.getToolCall(callId, childId);
    if (!isChild) this.endReasoning();
    if (isChild && getSubagentPartAction(this.options.getSubagentMode(), 'tool') === 'ignore') return;
    // Text written before the call lands above its line.
    this.emitTail(isChild ? this.childResponse : this.response, isChild);
    // What a send tool posted is what the topic sees of the call: its «✅» would land under the answer and stay there.
    const isSendTool = checkIsAnswerTool(call.name);
    if (isSendTool && status !== 'error') {
      if (status === 'completed') this.withdrawSendFailure();
      return;
    }
    this.isSendFailureLatestStatus = isSendTool;
    const isDelegating = call.name === subagentToolName && (status === 'pending' || status === 'running');
    if (isDelegating) this.pendingStatus = this.options.translate(() => buildDelegatingStatusText(call.title));
    // The title brings its own dots.
    else if (status === 'running' && call.title?.endsWith(cutTitleEnd)) this.pendingStatus = `🔧 ${call.title}`;
    else {
      this.pendingStatus = buildOpenCodeToolStatusText(call.name, {
        status,
        ...(call.title === null ? {} : { title: call.title }),
        ...(error === undefined ? {} : { error: getOpenCodeErrorMessage(error) }),
      });
    }
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = setTimeout(() => this.sendPendingStatus(), statusDebounceMs);
  }

  /**
   * A send delivered: the «❌» of the failed one before it goes, unless another tool's line replaced it. The bot itself clears only
   * the topic a send posts into, and a retry can go to another one.
   */
  private withdrawSendFailure(): void {
    if (!this.isSendFailureLatestStatus) return;
    this.isSendFailureLatestStatus = false;
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    this.pendingStatus = null;
    // Also for one still held back: an earlier «❌» may be on the screen.
    this.options.withdrawStatus();
  }

  private sendPendingStatus(): void {
    if (this.statusTimer) clearTimeout(this.statusTimer);
    this.statusTimer = null;
    if (this.pendingStatus !== null) this.options.emitStatus(this.pendingStatus);
    this.pendingStatus = null;
  }
}
