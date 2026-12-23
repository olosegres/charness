import { checkIsAbortError } from '../utils';
import { sendNotSettled, startSendTimeLimit, uploadCutOffAdvice, type SendTimeLimit } from './sendTimeLimit';
import { landStreamedOutputWithinLimit } from './streamedOutputLanding';
import { cutTextSurrogateSafe } from './surrogateSafeCut';
import type { SendFilesToThread } from './fileSendService';
import { formatSentKinds, type SentKind } from './sentKindsSummary';
import type { ReplyOutcome, SentItem } from './sentIdsSummary';

/**
 * @description Deliver a batch of DISCRETE messages into a topic. Unlike the
 * normal agent-output path (which coalesces / glues a burst into the fewest
 * messages), this sends each input item as its OWN Telegram message — the
 * primitive behind the `send_messages_to_user` MCP tool, used when an agent
 * wants several separate messages (e.g. a per-item news digest: one message per
 * headline). A single input string that renders past Telegram's cap is split
 * defensively, but two distinct inputs are NEVER merged.
 *
 * Each item may ALSO carry ONE attachment: an item with a `path` is delivered
 * through the SAME secure file-send pipeline as `send_file_to_user` (its `text`
 * becomes the media caption, trimmed to Telegram's 1024-char cap), reusing all
 * of that pipeline's path-safety, media classification, and dispatch. An item
 * without a `path` is a plain text message exactly as before.
 *
 * Kept dependency-free of `bot.ts` (which builds a Telegraf instance at module
 * load): the caller injects the target resolver, the per-chunk sender, and the
 * reusable file-send closure, so this service composes with the same paced send
 * path the rest of the bot uses and stays unit-testable in isolation (mirrors
 * `createSendFilesToThread`).
 */

/**
 * @name DiscreteMessageItem
 * @description One item of a `send_messages_to_user` batch. A plain string is a
 * text-only message (backward-compatible). An object may carry a text body, an
 * attachment `path` (relative to the bound folder), or both; `asFile` forces the
 * document override on the attachment. At least one of `text`/`path` must be
 * non-empty on an object item.
 */
export type DiscreteMessageItem =
  | string
  | { text?: string; path?: string; asFile?: boolean };

/**
 * @name SendMessagesToThreadResult
 * @description `undeliveredCount` on success counts the messages that were
 * attempted but did not land (a partial delivery stays `ok`), so a caller can
 * tell a partial delivery from a full one without parsing `summary`.
 * `sentMessageIds` are the TEXT messages that landed, in order — what a caller
 * pins or edits afterwards (an answer's pin, S8); attachments are not listed. `sentItems` is what the agent is told
 * (`sentIdsSummary.ts`): every item that landed, attachments too, with the id of the first message it became; a failed or
 * cancelled batch carries it only when something landed. `replyOutcome` says how `replyToMessageId` ended; absent without one, when
 * nothing is known to have landed, and when the call's texts did not (their own lines say why). A
 * batch with a message of unknown outcome (`deliveryUnknown`) lists every one that
 * landed, before and after it, and counts in `certainlyMissingCount` what certainly did not reach the
 * topic besides it (failed, or not sent): that must be sent again, the unknown must not. Every item that did not land has a line of its own in
 * `summary` / `error`, with its number in the batch (TGC-58).
 */
export type SendMessagesToThreadResult =
  | { ok: true; summary: string; undeliveredCount: number; sentMessageIds: number[]; sentItems: SentItem[]; replyOutcome?: ReplyOutcome }
  | { ok: false; error: string; sentItems?: SentItem[]; replyOutcome?: ReplyOutcome }
  | { ok: false; kind: 'deliveryUnknown'; error: string; sentMessageIds: number[]; sentItems: SentItem[]; replyOutcome?: ReplyOutcome; certainlyMissingCount: number };

export type SendMessagesToThread = (
  threadKey: string,
  args: SendMessagesToThreadOptions,
) => Promise<SendMessagesToThreadResult>;

export interface SendMessagesToThreadOptions {
  /** The items to deliver, in order; each becomes its own Telegram message. */
  messages: DiscreteMessageItem[];
  /**
   * Canonical directory granted by a directory-scoped MCP token. Threaded into
   * every attachment send so the file pipeline re-checks the binding, exactly
   * like `send_file_to_user`.
   */
  authorizedWorkDir?: string;
  /**
   * The clock of the call this batch is sent for, started and ended by the caller (`sendTimeLimit.ts`): the batch stops in time to
   * answer before the agent's client gives up, and when the client cancels. The cancellation is checked between items (best-effort,
   * coarse) AND caught when an in-flight attachment send rejects with it, so either way the caller gets the structured "cancelled
   * after delivering N" result. Absent: nobody waits, and the batch takes as long as it takes.
   */
  timeLimit?: SendTimeLimit;
  /** What sends the batch, for the journal: the tool's name, or the request it answers. */
  origin?: string;
  /**
   * The message of the topic the batch replies to, one the agent posted there ({@link SendMessagesToThreadDeps.checkIsAgentMessage};
   * any other is not passed on): its first text message that lands is the reply (each text carries it until one is
   * known to have landed, a split text part by part), everything else goes out as before. Attachments never carry it.
   */
  replyToMessageId?: number;
}

/**
 * Upper bound on how many discrete messages one call may deliver. A per-item
 * news digest is ~30–40 messages; 50 leaves headroom while bounding a runaway
 * call (each message is separately rate-paced, so a large batch also floods the
 * topic with notifications).
 */
export const maxDiscreteMessages = 50;

/**
 * How many times one message (a text chunk or an attachment) is sent when its send FAILED for a reason that may pass (a 5xx,
 * a network error before Telegram had the request, an upload that stopped half-way): once more, in its place, so the batch keeps its
 * order. A send of unknown outcome is never sent again — it may be in the topic.
 */
export const maxMessageSendAttempts = 2;

/**
 * @description How the send of one text message ended: `sent` with its id (`isReplyLost`, set only when true: it was asked to be a reply
 * and landed as a plain message); `failed` — it certainly did not land, and `isRetryable`
 * says whether sending it again may help; `unknown` — it may or may not be in the topic, and is never sent again; `cancelled` — the
 * batch stopped (`signal`) before it was sent, so it certainly did not land. `reason` is what the platform or the connection said.
 */
export type MessageChunkSendOutcome =
  | { kind: 'sent'; messageId: number; isReplyLost?: boolean }
  | { kind: 'failed'; isRetryable: boolean; reason: string }
  | { kind: 'unknown'; reason: string }
  | { kind: 'cancelled' };

export interface SendMessagesToThreadDeps<TTarget> {
  /** Map the scope-resolved thread key string to the concrete send target. */
  resolveTarget(threadKey: string): { ok: true; target: TTarget } | { ok: false; error: string };
  /**
   * Send ONE already-split chunk as its own permanent message; one still waiting for its turn when `signal` aborts is taken back
   * (`cancelled`). The caller wires this to the bot's paced HTML-with-plain-fallback send so ordering / rate-limiting / `/clear`
   * tracking are reused. With `replyToMessageId` the message is a reply to it, or lands without the link and says so (`isReplyLost`).
   */
  sendChunk(target: TTarget, chunk: string, signal?: AbortSignal, replyToMessageId?: number): Promise<MessageChunkSendOutcome>;
  /**
   * Deliver ONE attachment via the SAME reusable file-send pipeline behind
   * `send_file_to_user` (path-safety, media classification, album/size rules,
   * 1024-char caption trim all reused). The caller injects the exact
   * `sendFilesToThread` closure it already built for the file tool.
   */
  sendFiles: SendFilesToThread;
  /**
   * The connector's own splitter — injected rather than imported so this
   * service stays platform-neutral (the cap and the split rule are the
   * surface's, not this service's).
   */
  splitMessage(text: string, maxLength: number, measureRendered: (chunk: string) => number): string[];
  /** Max SOURCE length per message handed to {@link SendMessagesToThreadDeps.splitMessage} (defensive split). */
  maxMessageLength: number;
  /** Rendered-length measure so an over-cap RENDERED message is split like normal output. */
  measureRendered(chunk: string): number;
  /**
   * Land what the agent streamed before this call into the topic — the text its backend still batches and the output the topic
   * still debounces or is sending — so the messages of this call are posted BELOW it. The agent writes its text, then calls the
   * tool: without this the text, held back for a moment, would appear under the messages it led up to. A landing that fails is
   * logged and never holds the messages back, and one that does not end within `streamedOutputLandingLimitMs` is given up on:
   * a send that hangs must not hold the agent's tool call.
   */
  landStreamedOutput(target: TTarget): Promise<void>;
  /** Whether the agent posted message `messageId` in the target's topic: the only messages a `reply_to` may name. */
  checkIsAgentMessage(target: TTarget, messageId: number): boolean;
  /** Put messages that just landed on that record, attachments too. One that cannot be written is logged and never fails the send. */
  recordAgentMessages(target: TTarget, messageIds: readonly number[]): Promise<void>;
  /**
   * Drop the topic's tool status frame — the «🔧 <this tool>» line the call itself put up — before the messages are posted, as
   * real output does: otherwise it would sit just above the messages (above a pinned answer) until the agent's next output
   * (TGC-43 #7). Called after the landing, so a frame that waited for the landing is dropped too. Resolves once no frame can appear
   * above the messages any more; must not reject.
   */
  dropToolStatus(target: TTarget): Promise<void>;
}

/**
 * @name NormalizedMessageItem
 * @description A validated batch item, already classified as a text send, an
 * attachment send, a skip (blank text), or a fatal validation error.
 */
type NormalizedMessageItem =
  | { kind: 'text'; text: string }
  | { kind: 'file'; path: string; caption?: string; asFile?: boolean }
  | { kind: 'skip' }
  | { kind: 'invalid'; error: string };

/** A validated item ready to deliver — {@link NormalizedMessageItem} minus the fatal `invalid` case. */
type DeliverableMessageItem = Exclude<NormalizedMessageItem, { kind: 'invalid' }>;

/**
 * @description One message of a batch that did not land: `failed` (with why, and how often it was sent) or `unknown` (with
 * why). `itemNumber` is the item's place in the batch, from 1; `part` is the part of a split text.
 */
interface UndeliveredMessage {
  itemNumber: number;
  itemLabel: string;
  part: TextPart | null;
  outcome: 'failed' | 'unknown';
  reason: string;
  attempts: number;
}

/** How one send of one message ended; `cancelled` — the batch stopped before the message was sent. `messageIds`: the messages it became. */
type MessageSendOutcome =
  | { kind: 'sent'; sentKinds: readonly SentKind[]; messageIds: readonly number[]; isReplyLost?: boolean }
  | { kind: 'failed'; isRetryable: boolean; reason: string }
  | { kind: 'unknown'; reason: string }
  | { kind: 'cancelled' };

/**
 * One part of a split text: `label` is its place (`part 2 of 3`), `start` how it begins. The bot does the splitting, so the agent can
 * find the place in its own text by the start alone.
 */
interface TextPart {
  label: string;
  start: string;
}

/** One Telegram message of an item: the attachment, or its text, whole (`part` is null) or one part of it. */
interface ItemMessage {
  part: TextPart | null;
  send: () => Promise<MessageSendOutcome>;
}

/**
 * Where a batch stopped before its end: at the item at `index`, from `part` on when earlier parts of it were already sent.
 * `cutUpload` is that item when it is a file whose upload had started.
 */
interface BatchStop {
  index: number;
  part: TextPart | null;
  cutUpload: { itemNumber: number; itemLabel: string } | null;
}

/** Longest text quoted in an item's label. */
const itemLabelTextPreviewLength = 30;

/** Longest start of a part quoted: long enough to be found in the agent's own text. */
const partStartPreviewLength = 60;

/** A code fence at the start of a part: usually the splitter's own, reopening a block it cut, so not in the agent's text there. */
const leadingFencePattern = /^```[^\n]*\n/;

/** The guidance that follows the item lines, once per result. */
const unknownItemGuidance =
  'An item or part of unknown outcome may already be in the topic: do not send it again unless the user says it is missing.';
const failedItemGuidance = 'A failed item or part did not reach the topic: send it again if it is still needed.';

/** Why a message that had not settled when the answer was due is of unknown outcome. */
const notSettledReason = 'it was still being sent when the time of this call ran out';

/** Trim a value and report whether anything non-blank remains. */
function getNonBlank(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return value.trim().length > 0 ? value : undefined;
}

/**
 * @description Classify one raw batch item. A plain non-empty string is a text
 * message; a blank string is skipped (a stray separator never posts an empty
 * bubble). An object with a non-blank `path` is an attachment send (its `text`
 * becomes the caption when non-blank); an object with only text is a text
 * message; an object with neither is a fatal validation error (the agent sent
 * an empty item).
 */
function normalizeDiscreteMessageItem(item: DiscreteMessageItem): NormalizedMessageItem {
  if (typeof item === 'string') {
    return item.trim().length === 0 ? { kind: 'skip' } : { kind: 'text', text: item };
  }
  const path = getNonBlank(item.path);
  const text = getNonBlank(item.text);
  if (path !== undefined) {
    return {
      kind: 'file',
      path,
      ...(text !== undefined ? { caption: text } : {}),
      ...(item.asFile !== undefined ? { asFile: item.asFile } : {}),
    };
  }
  if (text !== undefined) return { kind: 'text', text };
  return { kind: 'invalid', error: 'each message item must have a non-empty text or path' };
}

/** Pluralised "N message(s)" for the human summary. */
function formatMessageCount(count: number): string {
  return `${count} message${count === 1 ? '' : 's'}`;
}

/** `item 2` / `items 1 (from part 2 of 3), 3, 4` for the human summary. */
function formatItemPlaces(itemPlaces: readonly string[]): string {
  return `${itemPlaces.length === 1 ? 'item' : 'items'} ${itemPlaces.join(', ')}`;
}

/** Resolves when `signal` aborts; never without one. */
function waitForAbort(signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) resolve();
    else signal?.addEventListener('abort', () => resolve(), { once: true });
  });
}

/** The start of `text` on one line, `maxLength` characters at most. */
function getTextPreview(text: string, maxLength: number): string {
  const flatText = text.replace(/\s+/g, ' ').trim();
  return flatText.length > maxLength ? `${cutTextSurrogateSafe(flatText, maxLength)}…` : flatText;
}

/** What names an item in its line: the attachment's path, or the start of the text. */
function getItemLabel(item: Exclude<DeliverableMessageItem, { kind: 'skip' }>): string {
  if (item.kind === 'file') return item.path;
  return `text "${getTextPreview(item.text, itemLabelTextPreviewLength)}"`;
}

/** One undelivered message as a line of the result: `Item 2 (b.png): delivery unknown — …`, `Item 3 (text "…"), part 2 of 3 (starting "…"): …`. */
function formatUndeliveredLine(message: UndeliveredMessage): string {
  const part = message.part === null ? '' : `, ${message.part.label} (starting "${message.part.start}")`;
  const place = `Item ${message.itemNumber} (${message.itemLabel})${part}`;
  if (message.outcome === 'unknown') return `${place}: delivery unknown — ${message.reason}`;
  const tries = message.attempts > 1 ? ` (tried ${message.attempts} times)` : '';
  return `${place}: not delivered — ${message.reason.replace(/\.$/, '')}${tries}.`;
}

/**
 * @description Send one message, and once more when it failed for a reason that may pass ({@link maxMessageSendAttempts}). An
 * exception nobody expected says nothing about where the message is, so it is `unknown`: it must neither stop the batch nor
 * invite a second copy. An upload rejects when the call is cancelled, which is `cancelled`.
 */
async function sendWithRetry(
  send: () => Promise<MessageSendOutcome>,
  signal: AbortSignal | undefined,
): Promise<{ outcome: MessageSendOutcome; attempts: number }> {
  const sendOnce = async (): Promise<MessageSendOutcome> => {
    try {
      return await send();
    } catch (error) {
      if (checkIsAbortError(error)) return { kind: 'cancelled' };
      return { kind: 'unknown', reason: error instanceof Error ? error.message : String(error) };
    }
  };
  let attempts = 1;
  let outcome = await sendOnce();
  while (outcome.kind === 'failed' && outcome.isRetryable && attempts < maxMessageSendAttempts && !signal?.aborted) {
    attempts += 1;
    outcome = await sendOnce();
  }
  return { outcome, attempts };
}

/**
 * @description Build the discrete-message sender. Each item is delivered as its
 * OWN message, preserving order: a text item is split (defensively) into
 * Telegram-sized chunks and each chunk sent separately; an attachment item goes
 * through the injected file-send pipeline as a single path (text → caption).
 *
 * EVERY item is tried, and each one is reported on its own (TGC-58): a message whose delivery outcome is unknown is never
 * sent again (it may be in the topic) and stops nothing — the items after it are still sent; a message whose send FAILED for
 * a reason that may pass is sent once more, in its place ({@link maxMessageSendAttempts}). Every message that did not land
 * gets a line of the result, with its item's number and why, and a line of the journal. Any message of unknown outcome makes
 * the result `deliveryUnknown`, so the agent is told not to resend blindly.
 *
 * Cancellation is checked between items (coarse — a chunk already dispatched to
 * the pacer still lands) and is ALSO caught when it is raised from inside an
 * in-flight attachment send: `sendFiles` rejects on abort rather than returning
 * (an ambiguous delivery it RETURNS, so that is never taken for a cancellation),
 * and letting that escape hid how many messages had already landed (the agent's
 * natural retry then posted them twice). The cancellation names the items not sent.
 *
 * A client that waits only so long gets its answer before it gives up ({@link SendMessagesToThreadOptions.timeLimit}): the batch
 * stops, takes back what has not left, and names every item it did not send. That is a partial delivery, not a cancellation: the
 * agent reads it and sends the rest in another call.
 *
 * The agent's streamed text lands first ({@link SendMessagesToThreadDeps.landStreamedOutput}), then the tool's own status frame
 * is dropped ({@link SendMessagesToThreadDeps.dropToolStatus}): the messages are the last thing the agent has written when they
 * are posted, so they are posted last — the answer of `answer_request` rides this sender too.
 *
 * Items are validated up front (an all-empty object → error, nothing sent) so
 * the service mirrors the MCP schema's all-or-nothing rejection. Failure is NOT
 * swallowed: if every send failed the result is an ERROR, so the agent knows nothing reached the topic instead of reading
 * a false "Delivered 0" success; a partial failure stays `ok` but says how many
 * landed. The summary names what landed per kind (`1 text, 2 photos`), the
 * attachment kinds taken from what the file pipeline reports it SENT, never from
 * the extension.
 */
export function createSendMessagesToThread<TTarget>(
  deps: SendMessagesToThreadDeps<TTarget>,
): SendMessagesToThread {
  return async (threadKey, { messages, authorizedWorkDir, origin, replyToMessageId, timeLimit = startSendTimeLimit(undefined, undefined) }) => {
    const normalized: DeliverableMessageItem[] = [];
    for (const rawItem of messages) {
      const item = normalizeDiscreteMessageItem(rawItem);
      if (item.kind === 'invalid') return { ok: false, error: item.error };
      normalized.push(item);
    }

    const resolved = deps.resolveTarget(threadKey);
    if (!resolved.ok) return { ok: false, error: resolved.error };
    const { target } = resolved;
    const { signal } = timeLimit;
    await Promise.race([landStreamedOutputWithinLimit(() => deps.landStreamedOutput(target), threadKey), waitForAbort(signal)]);
    await Promise.race([deps.dropToolStatus(target), waitForAbort(signal)]);

    let attempted = 0;
    let landed = 0;
    const deliveredKinds: SentKind[] = [];
    const sentMessageIds: number[] = [];
    const sentItems: SentItem[] = [];
    // Checked before anything goes out: the call's own messages are not yet on the record.
    const isReplyToAgentMessage = replyToMessageId !== undefined && deps.checkIsAgentMessage(target, replyToMessageId);
    // The reply the next text carries; dropped once a text is known to have landed.
    let pendingReplyToId = isReplyToAgentMessage ? replyToMessageId : undefined;
    let textReplyOutcome: ReplyOutcome | undefined;
    const undelivered: UndeliveredMessage[] = [];
    const deliveredItemNumbers: number[] = [];
    const itemCount = normalized.length;
    const journalPrefix = `[send] ${threadKey}${origin === undefined ? '' : ` ${origin}`}`;

    /** The items a stop leaves unsent, by number: the one it came at and every later one that has something to send. */
    const getNotSentPlaces = ({ index, part }: BatchStop): string[] =>
      normalized.flatMap((item, itemIndex) => {
        if (itemIndex < index || item.kind === 'skip') return [];
        return [itemIndex === index && part !== null ? `${itemIndex + 1} (from ${part.label}, starting "${part.start}")` : `${itemIndex + 1}`];
      });

    /** How the call's `replyToMessageId` ended, when the result has something to say of it. */
    const getReplyOutcome = (): ReplyOutcome | undefined => {
      if (replyToMessageId === undefined || landed === 0) return undefined;
      if (!isReplyToAgentMessage) return 'notInTopic';
      return normalized.some((item) => item.kind === 'text') ? textReplyOutcome : 'noText';
    };

    const noteUndelivered = (message: UndeliveredMessage): void => {
      undelivered.push(message);
      const what = message.outcome === 'unknown' ? 'delivery unknown' : `not delivered (sent ${message.attempts}×)`;
      const part = message.part === null ? '' : `, ${message.part.label}`;
      console.warn(`${journalPrefix} item ${message.itemNumber} of ${itemCount} (${message.itemLabel}${part}): ${what} — ${message.reason}`);
    };

    /** The batch's result; `stop` is where it stopped early, absent when it got through. */
    const buildResult = (stop?: BatchStop): SendMessagesToThreadResult => {
      const notSentPlaces = stop === undefined ? [] : getNotSentPlaces(stop);
      const isStoppedByTime = notSentPlaces.length > 0 && timeLimit.checkIsTimeUp();
      const isCancelled = notSentPlaces.length > 0 && !isStoppedByTime;
      const unknownCount = undelivered.filter((message) => message.outcome === 'unknown').length;
      const failedCount = undelivered.length - unknownCount;
      const lines = undelivered.map(formatUndeliveredLine);
      if (undelivered.length > 0 && deliveredItemNumbers.length > 0) {
        lines.push(`Items delivered: ${deliveredItemNumbers.join(', ')}.`);
      }
      if (isStoppedByTime) {
        const cutUpload = stop?.cutUpload ?? null;
        const cutUploadNote = cutUpload === null ? '' : ` (the upload of item ${cutUpload.itemNumber} did not finish)`;
        console.warn(`${journalPrefix}: the time of the call ran out, not sent: ${formatItemPlaces(notSentPlaces)}${cutUploadNote}`);
        const isOnlyItem = notSentPlaces.length === 1;
        const fromThere = stop?.part ? `, ${isOnlyItem ? '' : `item ${stop.index + 1} `}only from there on` : '';
        lines.push(`Not sent, the time of this call ran out: ${formatItemPlaces(notSentPlaces)}. Send ${isOnlyItem ? 'it' : 'them'} in another call${fromThere}.`);
        if (cutUpload !== null) lines.push(`Item ${cutUpload.itemNumber} (${cutUpload.itemLabel}): its upload did not finish in that time. ${uploadCutOffAdvice}`);
      }
      if (unknownCount > 0) lines.push(unknownItemGuidance);
      if (failedCount > 0) lines.push(failedItemGuidance);
      const detail = lines.map((line) => `\n${line}`).join('');

      const deliveredKindsSuffix = landed > 0 ? `: ${formatSentKinds(deliveredKinds)}` : '';
      let headline: string;
      if (isCancelled) {
        headline = `cancelled after delivering ${formatMessageCount(landed)}; not sent: ${formatItemPlaces(notSentPlaces)}.`;
      } else if (attempted > 0 && landed === 0 && unknownCount === 0) {
        headline = 'Failed to deliver any message to the topic.';
      } else if (landed === attempted) {
        headline = `Delivered ${formatMessageCount(landed)}${deliveredKindsSuffix}.`;
      } else {
        const missing = [
          ...(failedCount > 0 ? [`${failedCount} failed to send`] : []),
          ...(unknownCount > 0 ? [`${unknownCount} of unknown outcome`] : []),
        ].join(', ');
        headline = `Delivered ${landed} of ${attempted} messages (${missing})${deliveredKindsSuffix}.`;
      }
      const text = `${headline}${detail}`;
      const replyOutcome = getReplyOutcome();
      const reply = replyOutcome === undefined ? {} : { replyOutcome };

      if (unknownCount > 0) return { ok: false, kind: 'deliveryUnknown', error: text, sentMessageIds, sentItems, ...reply, certainlyMissingCount: failedCount + notSentPlaces.length };
      const undeliveredCount = attempted - landed + notSentPlaces.length;
      if (isCancelled || (undeliveredCount > 0 && landed === 0)) return { ok: false, error: text, ...(sentItems.length > 0 ? { sentItems } : {}), ...reply };
      return { ok: true, summary: text, undeliveredCount, sentMessageIds, sentItems, ...reply };
    };

    const getItemMessages = (item: Exclude<DeliverableMessageItem, { kind: 'skip' }>): ItemMessage[] => {
      if (item.kind === 'file') {
        const send = async (): Promise<MessageSendOutcome> => {
          const result = await deps.sendFiles(threadKey, {
            paths: [item.path],
            ...(item.caption !== undefined ? { caption: item.caption } : {}),
            ...(item.asFile !== undefined ? { asFile: item.asFile } : {}),
            ...(authorizedWorkDir !== undefined ? { authorizedWorkDir } : {}),
            signal,
          });
          if (result.ok) return { kind: 'sent', sentKinds: result.sentKinds, messageIds: result.messageIds ?? [] };
          if ('kind' in result) return { kind: 'unknown', reason: result.error };
          return { kind: 'failed', isRetryable: result.isRetryable === true, reason: result.error };
        };
        return [{ part: null, send }];
      }
      const chunks = deps.splitMessage(item.text, deps.maxMessageLength, deps.measureRendered);
      return chunks.map((chunk, chunkIndex) => ({
        part: chunks.length > 1
          ? { label: `part ${chunkIndex + 1} of ${chunks.length}`, start: getTextPreview(chunk.replace(leadingFencePattern, ''), partStartPreviewLength) }
          : null,
        send: async () => {
          const outcome = await deps.sendChunk(target, chunk, signal, pendingReplyToId);
          return outcome.kind === 'sent'
            ? { kind: 'sent', sentKinds: ['text'], messageIds: [outcome.messageId], isReplyLost: outcome.isReplyLost }
            : outcome;
        },
      }));
    };

    for (const [index, item] of normalized.entries()) {
      if (item.kind === 'skip') continue;
      const itemNumber = index + 1;
      let isWholeItemDelivered = true;
      let isItemListed = false;
      for (const [messageIndex, message] of getItemMessages(item).entries()) {
        const isNeverStarted = signal?.aborted === true;
        const settled = isNeverStarted
          ? { outcome: { kind: 'cancelled' as const }, attempts: 0 }
          : await timeLimit.settleInTime(sendWithRetry(message.send, signal));
        const { outcome, attempts } = settled === sendNotSettled
          ? { outcome: { kind: 'unknown' as const, reason: notSettledReason }, attempts: 1 }
          : settled;
        if (outcome.kind === 'cancelled') {
          return buildResult({
            index,
            part: messageIndex === 0 ? null : message.part,
            cutUpload: item.kind === 'file' && !isNeverStarted ? { itemNumber, itemLabel: getItemLabel(item) } : null,
          });
        }
        attempted += 1;
        if (outcome.kind === 'sent') {
          landed += 1;
          deliveredKinds.push(...outcome.sentKinds);
          try {
            await deps.recordAgentMessages(target, outcome.messageIds);
          } catch (error) {
            console.warn(`${journalPrefix} item ${itemNumber}: its message ids were not recorded, a later reply_to cannot name them — ${error instanceof Error ? error.message : String(error)}`);
          }
          if (item.kind === 'text') {
            sentMessageIds.push(...outcome.messageIds);
            if (pendingReplyToId !== undefined) {
              textReplyOutcome = outcome.isReplyLost ? 'lost' : 'linked';
              pendingReplyToId = undefined;
            }
          }
          const [firstMessageId] = outcome.messageIds;
          // Listed at once, not after the item: a batch stopped between two parts of a text has this item on the list already.
          if (!isItemListed && firstMessageId !== undefined) {
            isItemListed = true;
            sentItems.push({ itemNumber, messageId: firstMessageId });
          }
        } else {
          isWholeItemDelivered = false;
          noteUndelivered({
            itemNumber,
            itemLabel: getItemLabel(item),
            part: message.part,
            outcome: outcome.kind,
            reason: outcome.reason,
            attempts,
          });
        }
      }
      if (isWholeItemDelivered) deliveredItemNumbers.push(itemNumber);
    }

    return buildResult();
  };
}
