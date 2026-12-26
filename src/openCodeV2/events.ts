/**
 * @description The bot's reading of the OpenCode 2 event stream (`GET /api/event`), pure: one raw frame →
 * one {@link OpenCodeV2BotEvent} the adapter acts on, or `null` for what the bot does not use (catalog refreshes, project and
 * instruction updates, the step's `first-token` / `streamed` marks). Shapes are those of the pinned binary, recorded from it
 * (`openCodeV2Harness/`):
 *
 *   • routing: `data.sessionID`, for a form `data.form.sessionID`; `session.created` carries `parentID` (a sub-agent's lineage)
 *     and the session's `location.directory`;
 *   • a turn: `session.inbox.delivered` (the prompt with the bot's id reached the model loop) → `session.step.started` →
 *     text / reasoning / tool parts → `session.step.ended` (or `session.step.failed`) … → `session.execution.succeeded |
 *     failed | interrupted`; a tool event names the step's message (`assistantMessageID`);
 *   • a failed step whose retry is scheduled (`session.retry.scheduled`) is NOT the turn's end; only the execution's end is
 *     (`session.status` and `session.idle` are declared by the server but never sent);
 *   • the structured error (`{ type, message, status, retryAfterMs }`) is classified by its `type` first
 *     ({@link classifyOpenCodeV2Error}), its text by the bot's shared classifier only where the type says nothing.
 */

import { checkIsClaudeAuthRefusal, classifyAgentApiError } from '../apiErrorRetry';
import type { AgentApiErrorClass } from '../types';
import { checkIsRecord } from '../utils/checkIsRecord';
import type { FormField } from '../utils/openCodeFormFlow';
import type { OpenCodeV2Job } from './client';

/** A raw frame of `/api/event`. */
export interface OpenCodeV2RawEvent {
  id?: string;
  type: string;
  created?: number;
  location?: { directory: string };
  data?: Record<string, unknown>;
}

/** V2's structured error (`Session.StructuredError`). */
export interface OpenCodeV2StructuredError {
  type: string;
  message: string;
  status?: number;
  retryAfterMs?: number;
}

export interface OpenCodeV2Form {
  id: string;
  sessionID: string;
  title?: string;
  /** `server`: the tool server that asks. */
  metadata?: { kind?: string; server?: string; message?: string; tool?: { messageID?: string; id?: string } };
  fields: FormField[];
  /** The server sent a field {@link fields} does not hold. */
  hasUnreadableField: boolean;
}

/** What the adapter acts on. `sessionId` is the routing key of every variant. */
export type OpenCodeV2BotEvent =
  | { kind: 'serverConnected' }
  | { kind: 'sessionCreated'; sessionId: string; parentId: string | null; directory: string | null; title: string | null }
  | { kind: 'inboxDelivered'; sessionId: string; inboxId: string }
  | { kind: 'executionStarted'; sessionId: string }
  | { kind: 'stepStarted'; sessionId: string; assistantMessageId: string; agent: string | null; model: { providerID: string; id: string } | null }
  | { kind: 'stepEnded'; sessionId: string; assistantMessageId: string; finish: string | null; tokens: OpenCodeV2Tokens | null }
  | { kind: 'stepFailed'; sessionId: string; assistantMessageId: string; error: OpenCodeV2StructuredError }
  | { kind: 'textStarted'; sessionId: string; assistantMessageId: string; ordinal: number }
  | { kind: 'textDelta'; sessionId: string; assistantMessageId: string; ordinal: number; delta: string }
  | { kind: 'textEnded'; sessionId: string; assistantMessageId: string; ordinal: number; text: string }
  | { kind: 'reasoningStarted'; sessionId: string; assistantMessageId: string; ordinal: number }
  | { kind: 'reasoningDelta'; sessionId: string; assistantMessageId: string; ordinal: number; delta: string }
  | { kind: 'reasoningEnded'; sessionId: string; assistantMessageId: string; ordinal: number; text: string }
  | { kind: 'toolStarted'; sessionId: string; assistantMessageId: string; callId: string; name: string }
  | { kind: 'toolCalled'; sessionId: string; assistantMessageId: string; callId: string; input: unknown }
  | { kind: 'toolProgress'; sessionId: string; assistantMessageId: string; callId: string; metadata: unknown }
  | { kind: 'toolSucceeded'; sessionId: string; assistantMessageId: string; callId: string; text: string; metadata: unknown }
  | { kind: 'toolFailed'; sessionId: string; assistantMessageId: string; callId: string; error: string }
  | { kind: 'retryScheduled'; sessionId: string; attempt: number | null; at: number | null; error: OpenCodeV2StructuredError | null }
  | { kind: 'executionSucceeded'; sessionId: string }
  /** `error` is `null` for one of an unknown shape, whose field names `errorFields` has. */
  | { kind: 'executionFailed'; sessionId: string; error: OpenCodeV2StructuredError | null; errorFields: string[] }
  | { kind: 'executionInterrupted'; sessionId: string; reason: string | null }
  | { kind: 'compactionStarted'; sessionId: string; reason: string | null; inputId: string | null }
  | { kind: 'compactionDelta'; sessionId: string; text: string }
  | { kind: 'compactionEnded'; sessionId: string; reason: string | null; inputId: string | null; text: string }
  | { kind: 'compactionFailed'; sessionId: string; reason: string | null; inputId: string | null; error: OpenCodeV2StructuredError | null }
  /** `directory` routes the form of a tool server, whose session is `global`. */
  | { kind: 'formCreated'; sessionId: string; directory: string | null; form: OpenCodeV2Form }
  | { kind: 'formReplied'; sessionId: string; formId: string }
  | { kind: 'formCancelled'; sessionId: string; formId: string }
  | { kind: 'permissionAsked'; sessionId: string; requestId: string; action: string; resources: string[] }
  | { kind: 'permissionReplied'; sessionId: string; requestId: string }
  /** A background job started or ended; `sessionId` is the session that started it. */
  | { kind: 'jobUpdated'; sessionId: string; job: OpenCodeV2Job }
  | { kind: 'usageUpdated'; sessionId: string; tokens: OpenCodeV2Tokens | null; cost: number | null }
  | { kind: 'renamed'; sessionId: string; title: string };

export interface OpenCodeV2Tokens {
  input: number;
  output: number;
  reasoning: number;
  cache: { read: number; write: number };
}

/** @description The session an event belongs to: `data.sessionID`, else `data.form.sessionID`, else a job's `data.info.sessionID`. */
export function getOpenCodeV2EventSessionId(event: OpenCodeV2RawEvent): string | null {
  const data = event.data ?? {};
  if (typeof data.sessionID === 'string') return data.sessionID;
  const form = data.form;
  if (checkIsRecord(form) && typeof form.sessionID === 'string') return form.sessionID;
  if (event.type === 'experimental.job.updated' && checkIsRecord(data.info)) return getString(data.info.sessionID);
  return null;
}

/** @description Read one raw frame (see the file's header); `null` = nothing the bot acts on, or a frame of an unknown shape. */
export function classifyOpenCodeV2Event(raw: unknown): OpenCodeV2BotEvent | null {
  if (!checkIsRecord(raw) || typeof raw.type !== 'string') return null;
  const event = raw as unknown as OpenCodeV2RawEvent;
  const data = event.data ?? {};
  if (event.type === 'server.connected') return { kind: 'serverConnected' };
  const sessionId = getOpenCodeV2EventSessionId(event);
  if (sessionId === null) return null;
  const assistantMessageId = getString(data.assistantMessageID) ?? '';
  const ordinal = getNumber(data.ordinal) ?? 0;
  switch (event.type) {
    case 'session.created': {
      const location = checkIsRecord(data.location) ? getString(data.location.directory) : null;
      return { kind: 'sessionCreated', sessionId, parentId: getString(data.parentID), directory: location ?? event.location?.directory ?? null, title: getString(data.title) };
    }
    case 'session.inbox.delivered': {
      const inboxId = getString(data.inboxID);
      return inboxId === null ? null : { kind: 'inboxDelivered', sessionId, inboxId };
    }
    case 'session.execution.started':
      return { kind: 'executionStarted', sessionId };
    case 'session.step.started':
      return { kind: 'stepStarted', sessionId, assistantMessageId, agent: getString(data.agent), model: readModel(data.model) };
    case 'session.step.ended':
      return { kind: 'stepEnded', sessionId, assistantMessageId, finish: getString(data.finish), tokens: readTokens(data.tokens) };
    case 'session.step.failed': {
      const error = readStructuredError(data.error);
      return error === null ? null : { kind: 'stepFailed', sessionId, assistantMessageId, error };
    }
    case 'session.text.started':
      return { kind: 'textStarted', sessionId, assistantMessageId, ordinal };
    case 'session.text.delta':
      return { kind: 'textDelta', sessionId, assistantMessageId, ordinal, delta: getString(data.delta) ?? '' };
    case 'session.text.ended':
      return { kind: 'textEnded', sessionId, assistantMessageId, ordinal, text: getString(data.text) ?? '' };
    case 'session.reasoning.started':
      return { kind: 'reasoningStarted', sessionId, assistantMessageId, ordinal };
    case 'session.reasoning.delta':
      return { kind: 'reasoningDelta', sessionId, assistantMessageId, ordinal, delta: getString(data.delta) ?? '' };
    case 'session.reasoning.ended':
      return { kind: 'reasoningEnded', sessionId, assistantMessageId, ordinal, text: getString(data.text) ?? '' };
    case 'session.tool.input.started': {
      const callId = getString(data.id);
      return callId === null ? null : { kind: 'toolStarted', sessionId, assistantMessageId, callId, name: getString(data.name) ?? '' };
    }
    case 'session.tool.called': {
      const callId = getString(data.id);
      return callId === null ? null : { kind: 'toolCalled', sessionId, assistantMessageId, callId, input: data.input };
    }
    case 'session.tool.progress': {
      const callId = getString(data.id);
      return callId === null ? null : { kind: 'toolProgress', sessionId, assistantMessageId, callId, metadata: data.metadata };
    }
    case 'session.tool.success': {
      const callId = getString(data.id);
      return callId === null ? null : { kind: 'toolSucceeded', sessionId, assistantMessageId, callId, text: readContentText(data.content), metadata: data.metadata };
    }
    case 'session.tool.failed': {
      const callId = getString(data.id);
      const error = checkIsRecord(data.error) ? (getString(data.error.message) ?? JSON.stringify(data.error)) : (getString(data.error) ?? '');
      return callId === null ? null : { kind: 'toolFailed', sessionId, assistantMessageId, callId, error };
    }
    case 'session.retry.scheduled':
      return { kind: 'retryScheduled', sessionId, attempt: getNumber(data.attempt), at: getNumber(data.at), error: readStructuredError(data.error) };
    case 'session.execution.succeeded':
      return { kind: 'executionSucceeded', sessionId };
    case 'session.execution.failed':
      return { kind: 'executionFailed', sessionId, error: readStructuredError(data.error), errorFields: checkIsRecord(data.error) ? Object.keys(data.error) : [] };
    case 'session.execution.interrupted':
      return { kind: 'executionInterrupted', sessionId, reason: getString(data.reason) };
    case 'session.compaction.started':
      return { kind: 'compactionStarted', sessionId, reason: getString(data.reason), inputId: getString(data.inputID) };
    case 'session.compaction.delta':
      return { kind: 'compactionDelta', sessionId, text: getString(data.text) ?? getString(data.delta) ?? '' };
    case 'session.compaction.ended':
      return { kind: 'compactionEnded', sessionId, reason: getString(data.reason), inputId: getString(data.inputID), text: getString(data.text) ?? '' };
    case 'session.compaction.failed':
      return { kind: 'compactionFailed', sessionId, reason: getString(data.reason), inputId: getString(data.inputID), error: readStructuredError(data.error) };
    case 'form.created': {
      const form = readOpenCodeV2Form(data.form);
      return form === null ? null : { kind: 'formCreated', sessionId, directory: event.location?.directory ?? null, form };
    }
    case 'form.replied':
    case 'form.cancelled': {
      const formId = getString(data.id) ?? (checkIsRecord(data.form) ? getString(data.form.id) : null);
      if (formId === null) return null;
      return event.type === 'form.replied' ? { kind: 'formReplied', sessionId, formId } : { kind: 'formCancelled', sessionId, formId };
    }
    case 'permission.asked': {
      const requestId = getString(data.id);
      if (requestId === null) return null;
      const resources = Array.isArray(data.resources) ? data.resources.filter((entry): entry is string => typeof entry === 'string') : [];
      return { kind: 'permissionAsked', sessionId, requestId, action: getString(data.action) ?? '', resources };
    }
    case 'permission.replied': {
      const requestId = getString(data.requestID) ?? getString(data.id);
      return requestId === null ? null : { kind: 'permissionReplied', sessionId, requestId };
    }
    case 'experimental.job.updated': {
      const { info } = data;
      return checkIsJob(info) ? { kind: 'jobUpdated', sessionId, job: info } : null;
    }
    case 'session.usage.updated':
      return { kind: 'usageUpdated', sessionId, tokens: readTokens(data.tokens), cost: getNumber(data.cost) };
    case 'session.renamed': {
      const title = getString(data.title);
      return title === null ? null : { kind: 'renamed', sessionId, title };
    }
    default:
      return null;
  }
}

/** V2 error types that mean a usage window (or a spend cap) is used up: waiting for its reset, or another account, helps. */
const usageLimitErrorTypes = new Set([
  'provider.quota',
  'provider.chatgpt-limit',
  'provider.chatgpt-workspace-limit',
  'provider.go-limit',
  'provider.free-limit',
  'provider.budget-limit',
  'provider.model-budget-limit',
]);

/** V2 error types of a short hiccup the bot retries with a backoff. */
const transientErrorTypes = new Set(['provider.rate-limit', 'provider.internal', 'provider.transport', 'provider.timeout']);

/** V2's error type of a refused sign-in: of a model call the provider refused (with `status`), or of a failed renewal (without). */
const signInErrorType = 'provider.auth';

/**
 * What a failed renewal of a sign-in says when the sign-in server could not be reached or could not answer (the words of the
 * pinned binary's OpenAI sign-in; other providers may word it differently and then count as refused).
 */
const signInOutageRe = /Request failed: (?:408|429|5\d\d)\b|Operation timed out|\b(?:ECONN[A-Z]*|ENOTFOUND|EAI_AGAIN)\b|Unable to connect|fetch failed/;

/** What the server makes of Claude Code's own request to sign in, whatever the reason it gives ahead of it. */
const claudeSignInAskedRe = /\bRun `claude auth login`|\bClaude Code is not logged in\b/;

/**
 * @description Whether a failed turn of a Claude Agent model was refused by Claude Code. A project's config can put another package in
 * its place: that one's missing key, or the answer of its address (an HTTP `status`, which an error of Claude Code never has), says
 * nothing of the Claude account.
 */
export function checkIsRefusedByClaudeCode({ message, status }: OpenCodeV2StructuredError): boolean {
  return status === undefined && (claudeSignInAskedRe.test(message) || checkIsClaudeAuthRefusal(message));
}

/**
 * @description The bot's class of a V2 structured error: by its `type` first; a generic type (`provider.error`, `provider.unknown`)
 * and one that is not the provider's (no `provider.` prefix) by its message through the shared classifier (`classifyAgentApiError`);
 * a refused request (`provider.invalid-request`) only for the two refusals the bot recovers: a history that ends on the model's
 * turn, a used-up prepaid balance. A renewal of the sign-in that failed for an outage is `transient`: nothing is wrong with the
 * sign-in. No access to a plan (`provider.go-access`) is no lost sign-in: nothing fixes it.
 * A usage limit carries its reset from `retryAfterMs` (counted from `failedAt`) when the provider gave one. `null` = an error no
 * retry or wait fixes (a refused request, a content filter, any other `provider.*` type): the turn simply failed.
 */
export function classifyOpenCodeV2Error(error: OpenCodeV2StructuredError, failedAt: number): AgentApiErrorClass | null {
  if (usageLimitErrorTypes.has(error.type)) {
    return error.retryAfterMs === undefined ? { kind: 'usageLimit' } : { kind: 'usageLimit', resetAt: failedAt + error.retryAfterMs };
  }
  if (transientErrorTypes.has(error.type)) return { kind: 'transient' };
  if (error.type === signInErrorType) {
    return error.status === undefined && signInOutageRe.test(error.message) ? { kind: 'transient' } : { kind: 'auth' };
  }
  if (error.type === 'provider.error' || error.type === 'provider.unknown' || !error.type.startsWith('provider.')) {
    if (claudeSignInAskedRe.test(error.message)) return { kind: 'auth' };
    return classifyAgentApiError(error.message, failedAt);
  }
  if (error.type !== 'provider.invalid-request') return null;
  const refusal = classifyAgentApiError(error.message, failedAt);
  return refusal?.kind === 'conversationTail' || (refusal?.kind === 'usageLimit' && refusal.isBalanceExhausted) ? refusal : null;
}

function getString(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function getNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function readModel(value: unknown): { providerID: string; id: string } | null {
  if (!checkIsRecord(value)) return null;
  const providerID = getString(value.providerID);
  const id = getString(value.id);
  return providerID === null || id === null ? null : { providerID, id };
}

function readTokens(value: unknown): OpenCodeV2Tokens | null {
  if (!checkIsRecord(value)) return null;
  const cache = checkIsRecord(value.cache) ? value.cache : {};
  return {
    input: getNumber(value.input) ?? 0,
    output: getNumber(value.output) ?? 0,
    reasoning: getNumber(value.reasoning) ?? 0,
    cache: { read: getNumber(cache.read) ?? 0, write: getNumber(cache.write) ?? 0 },
  };
}

const jobStatuses: ReadonlySet<unknown> = new Set<OpenCodeV2Job['status']>(['running', 'completed', 'error', 'cancelled']);

function checkIsJob(value: unknown): value is OpenCodeV2Job {
  return checkIsRecord(value) && typeof value.id === 'string' && typeof value.sessionID === 'string' && typeof value.kind === 'string' && jobStatuses.has(value.status)
    && checkIsRecord(value.time) && typeof value.time.started === 'number'
    && (value.title === undefined || typeof value.title === 'string') && (value.command === undefined || typeof value.command === 'string');
}

/** @description The structured error of a frame, `null` when absent or of another shape. */
export function readStructuredError(value: unknown): OpenCodeV2StructuredError | null {
  if (!checkIsRecord(value)) return null;
  const type = getString(value.type);
  const message = getString(value.message);
  if (type === null || message === null) return null;
  const status = getNumber(value.status);
  const retryAfterMs = getNumber(value.retryAfterMs);
  return { type, message, ...(status === null ? {} : { status }), ...(retryAfterMs === null ? {} : { retryAfterMs }) };
}

/** @description The text of a tool result's content parts. */
function readContentText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  return value.map((part) => (checkIsRecord(part) && typeof part.text === 'string' ? part.text : '')).join('');
}

const formFieldValueTypes: Record<string, 'string' | 'number' | 'boolean'> = {
  title: 'string', description: 'string', format: 'string', pattern: 'string', url: 'string',
  required: 'boolean', hidden: 'boolean', custom: 'boolean',
  minLength: 'number', maxLength: 'number', minimum: 'number', maximum: 'number', minItems: 'number', maxItems: 'number',
};

function checkIsFormOption(option: unknown): boolean {
  return checkIsRecord(option) && typeof option.value === 'string' && typeof option.label === 'string'
    && (option.description === undefined || typeof option.description === 'string');
}

function checkIsFormCondition(condition: unknown): boolean {
  return checkIsRecord(condition) && typeof condition.key === 'string' && typeof condition.op === 'string';
}

/** A field with its key and type, and everything else it has of the server's shape: a tool server's form is foreign data. */
function checkIsFormField(value: unknown): value is FormField {
  if (!checkIsRecord(value) || typeof value.key !== 'string' || typeof value.type !== 'string') return false;
  if (Object.entries(formFieldValueTypes).some(([name, type]) => value[name] !== undefined && typeof value[name] !== type)) return false;
  return (value.options === undefined || (Array.isArray(value.options) && value.options.every(checkIsFormOption)))
    && (value.when === undefined || (Array.isArray(value.when) && value.when.every(checkIsFormCondition)));
}

/** The words of a form's metadata; one of another shape is left out. */
function readFormMetadata(value: unknown): OpenCodeV2Form['metadata'] {
  if (!checkIsRecord(value)) return undefined;
  const { tool } = value;
  return {
    kind: getString(value.kind) ?? undefined,
    server: getString(value.server) ?? undefined,
    message: getString(value.message) ?? undefined,
    ...(checkIsRecord(tool) ? { tool: { messageID: getString(tool.messageID) ?? undefined, id: getString(tool.id) ?? undefined } } : {}),
  };
}

/** @description A form of a `form.created` frame or of a list; `null` for one without an id, a session or fields. */
export function readOpenCodeV2Form(value: unknown): OpenCodeV2Form | null {
  if (!checkIsRecord(value)) return null;
  const id = getString(value.id);
  const sessionID = getString(value.sessionID);
  if (id === null || sessionID === null || !Array.isArray(value.fields)) return null;
  const fields = value.fields.filter(checkIsFormField);
  return {
    id,
    sessionID,
    title: getString(value.title) ?? undefined,
    metadata: readFormMetadata(value.metadata),
    fields,
    hasUnreadableField: fields.length !== value.fields.length,
  };
}
