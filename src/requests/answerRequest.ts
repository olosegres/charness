import { tryKeyFromString, type SessionKey } from '../sessionKey';
import { getAnswerSink, type AnswerSinks } from '../platform/answerSink';
import { getReplyResultLine } from '../scheduler/sentReplyRule';
import { appendSentIdsLine, formatSentIdsLine, type ReplyOutcome } from '../utils/sentIdsSummary';
import { answerStyleInstruction } from './answerStyle';
import type { RequestLedger } from './requestLedger';
import type { ClosedRequestRecord, RequestAnswerKind, RequestCloseReason } from './types';
import { getQueueRequestKind } from '../trackers/projectBalance';

/**
 * @description The `answer_request` contract (request/answer core S3), kept out
 * of the MCP surface so the rules are testable without HTTP:
 *
 *   unknown id, or an id outside the caller's scope → refused, nothing sent
 *     (the two read the same, so a session cannot probe other topics' ids)
 *   delivery through the request platform's answer sink fails → refused, the
 *     request is unchanged and the agent may retry
 *   delivered, request open:   progress → counted, stays open
 *                              question / final → closes the request
 *   delivered, request closed: nothing changes (a late answer from a turn that
 *     outlived its request is still delivered — content is never dropped); a
 *     superseded request's result names the request that replaced it and says
 *     its prompt follows — the agent answers only what that one adds, never the
 *     same work twice (Claude Code delivers a message written mid-turn only
 *     after the turn ends, so this is the normal order there)
 */

/** The longest answer body accepted; the sinks split it to their surface's limits. */
export const answerBodyMaxLength = 100_000;

/** The answer kinds that close an open request, and the close reason each records. */
const closingAnswerReasons: Readonly<Record<RequestAnswerKind, RequestCloseReason | null>> = {
  progress: null,
  question: 'question',
  final: 'final',
};

/**
 * @name AnswerRequestDeps
 * @description The ledger (awaited until loaded — the bot MCP server serves
 * before the boot finished) and the answer sinks by platform.
 * `onAnswerDelivered` hears every answer that reached the requester, to an open
 * request or a closed one (the wake-up engine follows what comes after a final).
 */
export interface AnswerRequestDeps {
  ledger: Pick<RequestLedger, 'whenLoaded' | 'getRequest' | 'updateOpenRequest' | 'closeRequest'>;
  answerSinks: AnswerSinks;
  onAnswerDelivered?: (key: SessionKey, requestId: string, kind: RequestAnswerKind) => void;
  /**
   * A line the result of a `final` answer to an open request carries, or `null` — the todo registry's reminder when
   * the published list still shows work in progress that the request never touched (`todos/registry.ts`, D8).
   */
  getFinalAnswerNote?: (key: SessionKey, requestCreatedAt: number) => string | null;
}

/**
 * @name AnswerRequestArgs
 * @description One `answer_request` call. `checkIsConversationInScope` answers
 * whether the calling session's token covers a conversation (serialized key).
 */
export interface AnswerRequestArgs {
  requestId: string;
  kind: RequestAnswerKind;
  body: string;
  /** Platform-owned (a tracker's comment ids); handed to the sink untouched. */
  replyToCommentIds?: readonly string[];
  /** Platform-owned (a Telegram message of the agent's own); handed to the sink untouched. */
  replyToMessageId?: number;
  /** Platform-owned (files a tracker's answer carries); handed to the sink untouched. */
  files?: readonly string[];
  /** How long the agent's client waits for this call; handed to the sink, which answers before it gives up. */
  clientTimeoutMs?: number;
  checkIsConversationInScope: (conversationKey: string) => boolean;
}

/** @description What the tool reports back to the agent. */
export type AnswerRequestOutcome = { ok: true; message: string; conversationKey: string } | { ok: false; error: string };

function buildUnknownRequestError(requestId: string): string {
  return `Unknown request id "${requestId}". Answer only the request ids given to you in this conversation; nothing was sent.`;
}

/** The agent-facing line for an answer to a request that was open when it was delivered. */
function buildOpenAnswerMessage(requestId: string, kind: RequestAnswerKind, wasClosedMeanwhile: boolean): string {
  if (wasClosedMeanwhile) {
    return `Delivered. Request ${requestId} had just been closed (by a newer request or another answer), so nothing about it changed.`;
  }
  if (kind === 'progress') {
    return `Delivered. Request ${requestId} stays open — send the full result with kind "final" (or "question" if you need the requester) at the end of your turn. ${answerStyleInstruction}`;
  }
  return `Delivered. Request ${requestId} is now closed (${kind}).`;
}

/** The agent-facing line for an answer delivered to a request that was already closed. */
function buildClosedAnswerMessage(requestId: string, closed: ClosedRequestRecord): string {
  const replacedBy = closed.closeReason === 'superseded' && closed.supersededBy !== undefined
    ? ` by request ${closed.supersededBy} from the same requester; its prompt follows — reply only to what it adds, or say briefly that the answer is above`
    : '';
  return `Delivered. Request ${requestId} was already closed (${closed.closeReason}${replacedBy}), so nothing about it changed.`;
}

/**
 * @description The extra line of a `final` answer's result, or `null`. The answer is delivered and the request closed
 * by now: a failure here (a store that cannot be read) is logged and the result goes without the line — reported as an
 * error, it would make the agent answer twice.
 */
function getFinalAnswerNoteSafely(deps: AnswerRequestDeps, key: SessionKey, requestCreatedAt: number): string | null {
  try {
    return deps.getFinalAnswerNote?.(key, requestCreatedAt) ?? null;
  } catch (e) {
    console.error('[requests] the final answer\'s note could not be built:', e instanceof Error ? e.message : e);
    return null;
  }
}

/**
 * @description `text` with the id of the first message the answer became — a surface without message ids (a tracker) adds none — and,
 * when a reply was asked for and not linked, the line that says so.
 */
function addSentMessageLines(
  text: string,
  { messageIds, replyOutcome }: { messageIds?: readonly number[]; replyOutcome?: ReplyOutcome },
  replyToMessageId: number | undefined,
): string {
  const [messageId] = messageIds ?? [];
  const withId = appendSentIdsLine(text, formatSentIdsLine(messageId === undefined ? [] : [{ itemNumber: 1, messageId }], 1));
  const replyLine = getReplyResultLine(replyOutcome, replyToMessageId);
  return replyLine === null ? withId : `${withId}\n${replyLine}`;
}

/** @description Deliver one answer and apply the close rules. */
export async function answerRequest(deps: AnswerRequestDeps, args: AnswerRequestArgs): Promise<AnswerRequestOutcome> {
  await deps.ledger.whenLoaded();
  const lookup = deps.ledger.getRequest(args.requestId);
  if (!lookup || !args.checkIsConversationInScope(lookup.conversationKey)) {
    return { ok: false, error: buildUnknownRequestError(args.requestId) };
  }
  const key = tryKeyFromString(lookup.conversationKey);
  if (!key) {
    return { ok: false, error: `Request ${args.requestId} belongs to a conversation this bot cannot address; nothing was sent.` };
  }
  const sinkLookup = getAnswerSink(deps.answerSinks, key);
  if (!sinkLookup.ok) {
    return { ok: false, error: `Answers cannot be delivered to platform "${key.platform}" by this bot; nothing was sent.` };
  }

  const delivery = await sinkLookup.sink.deliverAnswer(key, {
    requestId: args.requestId,
    kind: args.kind,
    body: args.body,
    origin: lookup.request.origin,
    isRequestOpen: lookup.isOpen,
    ...(lookup.request.supersededRequestIds === undefined ? {} : { supersededRequestIds: lookup.request.supersededRequestIds }),
    ...(args.replyToCommentIds === undefined ? {} : { replyToCommentIds: args.replyToCommentIds }),
    ...(args.replyToMessageId === undefined ? {} : { replyToMessageId: args.replyToMessageId }),
    ...(args.files === undefined ? {} : { files: args.files }),
    ...(args.clientTimeoutMs === undefined ? {} : { clientTimeoutMs: args.clientTimeoutMs }),
  });
  if (!delivery.ok) {
    return { ok: false, error: `The answer was NOT delivered: ${delivery.error.replace(/\.$/, '')}. Request ${args.requestId} is unchanged; you may retry.` };
  }
  const warning = delivery.warning ? ` Note: ${delivery.warning}` : '';
  const addMessageLines = (text: string): string => addSentMessageLines(text, delivery, args.replyToMessageId);

  if (!lookup.isOpen) {
    deps.onAnswerDelivered?.(key, args.requestId, args.kind);
    return { ok: true, message: addMessageLines(`${buildClosedAnswerMessage(args.requestId, lookup.request)}${warning}`), conversationKey: lookup.conversationKey };
  }
  // A tracker balancer's offer (S4c) is settled by ANY answer, a progress note too: else it would stay open to a nudge, a second comment
  // or the give-up alert. Its reply comes as a new request.
  const isOfferRequest = getQueueRequestKind(lookup.request.origin) === 'offer';
  const closeReason = isOfferRequest ? 'question' : closingAnswerReasons[args.kind];
  const changed = closeReason
    ? await deps.ledger.closeRequest(args.requestId, closeReason)
    : await deps.ledger.updateOpenRequest(args.requestId, (current) => ({
      progressAnswerCount: current.progressAnswerCount + 1,
      // An answer proves the agent read the request: a later wake-up reminds, never re-posts it (R21),
      // and a post retry still pending is moot (R28).
      ...(current.prompt !== undefined && current.isPromptTakenIn !== true ? { isPromptTakenIn: true } : {}),
      ...(current.nextPostRetryAt !== undefined ? { nextPostRetryAt: undefined } : {}),
      // The agent spoke to the requester: no person's words are left unanswered (`isPersonInputUnanswered`) and no silent turn is
      // pending — a turn that sent a progress note is never a silent one. Both are cleared HERE, not only at the turn's end
      // (`decideTurnEnd`): the turn's watch is in memory and a restart may lose it, which must not leave the answered request «owed».
      ...(current.isPersonInputUnanswered === true ? { isPersonInputUnanswered: undefined } : {}),
      ...(current.silentTurnCount > 0 ? { silentTurnCount: 0 } : {}),
    }));
  // After the close: whoever hears it sees the request as it now stands.
  deps.onAnswerDelivered?.(key, args.requestId, args.kind);
  const finalNote = args.kind === 'final' ? getFinalAnswerNoteSafely(deps, key, lookup.request.createdAt) : null;
  const message = `${buildOpenAnswerMessage(args.requestId, isOfferRequest ? 'question' : args.kind, changed === null)}${warning}${finalNote === null ? '' : ` ${finalNote}`}`;
  return { ok: true, message: addMessageLines(message), conversationKey: lookup.conversationKey };
}
