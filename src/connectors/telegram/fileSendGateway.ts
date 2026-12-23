import {
  createReadStream,
  read,
  type NoParamCallback,
} from 'node:fs';
import { Readable } from 'node:stream';
import { finished } from 'node:stream/promises';
import AbortController, {
  type AbortSignal as TelegrafAbortSignal,
} from 'abort-controller';
import type {
  InputMediaDocument,
  InputMediaPhoto,
  InputMediaVideo,
} from 'telegraf/typings/core/types/typegram';
import type {
  FileDescriptorSnapshot,
  FileSendDocumentMediaGroup,
  FileSendMediaGroup,
} from '../../utils/fileSendPlan';
import {
  FileSendDeliveryUnknownError,
  FileUploadUnfinishedError,
  type FileSendGateway,
  type FileSendGatewayResult,
} from '../../utils/fileSendService';
import { checkIsAbortError, getAbortError } from '../../utils';
import { checkIsApiError, getErrorCode } from '../../sendErrorClassifier';
import { getSendFailureReason } from './telegramFailureRetry';
import { socketSendBufferMaxBytes, watchUploadRequest } from './uploadRequestWatch';

/** Telegraf input backed by one fresh source bounded to an owned descriptor snapshot. */
export interface TelegramDescriptorInputFile {
  source: Readable;
  filename: string;
}

/** Minimal sent-message shape shared by single sends and media-group results. */
export interface TelegramMessageId {
  message_id: number;
}

export type TelegramDescriptorInputMediaPhoto = Omit<InputMediaPhoto, 'media'> & {
  media: TelegramDescriptorInputFile;
};

export type TelegramDescriptorInputMediaVideo = Omit<InputMediaVideo, 'media'> & {
  media: TelegramDescriptorInputFile;
};

export type TelegramDescriptorInputMediaDocument = Omit<InputMediaDocument, 'media'> & {
  media: TelegramDescriptorInputFile;
};

/** Telegraf-compatible media group whose inputs all expose owned attempt streams. */
export type TelegramDescriptorMediaGroup =
  | readonly (TelegramDescriptorInputMediaPhoto | TelegramDescriptorInputMediaVideo)[]
  | readonly TelegramDescriptorInputMediaDocument[];

/** A stream may terminate without closing the descriptor retained by the service. */
const descriptorStreamFs = {
  read,
  close: (_fileDescriptor: number, callback: NoParamCallback) => callback(null),
};

type TelegramSingleSend<TTarget> = (
  target: TTarget,
  input: TelegramDescriptorInputFile,
  caption?: string,
  signal?: TelegrafAbortSignal,
) => Promise<TelegramMessageId>;

export type StartUploadTimer = (
  callback: () => void,
  delayMs: number,
) => () => void;

/** Longest wait for Telegram's response once it has the whole request body. */
export const telegramPostUploadResponseDeadlineMs = 30_000;

/** The part of an upload's deadline that does not depend on its size: the connection and Telegram's own start. */
export const telegramUploadDeadlineBaseMs = 30_000;

/** The slowest average rate a working link keeps while it uploads. */
export const telegramUploadMinBytesPerSecond = 64 * 1024;

/**
 * How long an upload may go without a byte leaving the process before it counts as stalled. The body leaves in chunks of at most
 * 64 KB, so a link that moves at all sends one far sooner.
 */
export const telegramUploadStallLimitMs = 60_000;

/** The time `sizeBytes` take at the slowest rate a working link keeps. */
function getSlowestTransferMs(sizeBytes: number): number {
  return Math.ceil((sizeBytes / telegramUploadMinBytesPerSecond) * 1000);
}

/**
 * @description How long the upload of `sizeBytes` may take in all (TGC-41); {@link telegramUploadStallLimitMs} ends one that stopped
 * moving sooner. Without them a connection that stalled mid-upload held the topic's send queue, and the answer behind it, until the
 * OS gave up.
 */
export function getTelegramUploadDeadlineMs(sizeBytes: number): number {
  return telegramUploadDeadlineBaseMs + getSlowestTransferMs(sizeBytes);
}

/**
 * @description How long to wait for Telegram's response once the whole body of `sizeBytes` left the process: the response's own time,
 * plus the time of what the OS may still be sending. A small file leaves the process at once, so on a slow link its whole upload
 * falls into this wait: a flat 30 s cut such photos off as «outcome unknown» while they were still on their way (TGC-58).
 */
export function getTelegramResponseDeadlineMs(sizeBytes: number): number {
  return telegramPostUploadResponseDeadlineMs + getSlowestTransferMs(Math.min(sizeBytes, socketSendBufferMaxBytes));
}

function startUploadTimer(
  callback: () => void,
  delayMs: number,
): () => void {
  const timer = setTimeout(callback, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Telegraf operations used for one delivery attempt. */
export interface TelegramFileSendGatewayDeps<TTarget> {
  sendPhoto: TelegramSingleSend<TTarget>;
  sendAnimation: TelegramSingleSend<TTarget>;
  sendVideo: TelegramSingleSend<TTarget>;
  sendDocument: TelegramSingleSend<TTarget>;
  sendMediaGroup: (
    target: TTarget,
    mediaGroup: TelegramDescriptorMediaGroup,
    signal?: TelegrafAbortSignal,
  ) => Promise<TelegramMessageId[]>;
  startPostUploadResponseDeadline?: StartUploadTimer;
  /** Starts the upload's own deadline ({@link getTelegramUploadDeadlineMs}); a timer unless a test drives it. */
  startUploadDeadline?: StartUploadTimer;
  /** Starts the wait for the upload's next progress ({@link telegramUploadStallLimitMs}); a timer unless a test drives it. */
  startUploadStallDeadline?: StartUploadTimer;
}

/** The deadlines of one delivery attempt of `sizeBytes`. */
interface DeliveryDeadlines {
  sizeBytes: number;
  startUploadDeadline: StartUploadTimer;
  startUploadStallDeadline: StartUploadTimer;
  startResponseDeadline: StartUploadTimer;
}

interface TelegrafAbortBridge {
  signal: TelegrafAbortSignal;
  abort: () => void;
}

/** Create the Telegraf-side controller; stream state decides whether to abort it. */
function createTelegrafAbortBridge(): TelegrafAbortBridge {
  const controller = new AbortController();
  return {
    signal: controller.signal,
    abort: () => controller.abort(),
  };
}

/**
 * Keep one attempt's streams alive only for its send callback. Terminal listeners
 * are registered before the callback starts. Cancellation destroys unread streams
 * and aborts the sender only while part of the request body has not left the process
 * ({@link watchUploadRequest}; a sender that makes no HTTP request is judged by its
 * streams). Once the whole body left, the callback owns the delivery outcome and must
 * settle before cleanup completes or a retry can begin.
 *
 * Until the body left, the upload has a deadline by its size and one for each pause in
 * its progress; expiry of either, or a connection that fails, is a
 * {@link FileUploadUnfinishedError}: Telegram cannot have the file. Then a bounded
 * response deadline starts; its expiry aborts the sender and leaves the outcome unknown.
 */
async function executeWithTerminalStreams<TResult>(
  streams: readonly Readable[],
  signal: AbortSignal | undefined,
  abortSender: () => void,
  deadlines: DeliveryDeadlines,
  send: () => Promise<TResult>,
): Promise<TResult> {
  const terminalPromises = streams.map(async (stream): Promise<boolean> => {
    try {
      await finished(stream, { cleanup: true });
    } catch {
      // destroy() rejects finished(); settlement, not that expected error, owns this boundary.
    }
    return stream.readableEnded;
  });

  const destroyLiveStreams = () => {
    for (const stream of streams) {
      if (!stream.destroyed && !stream.readableEnded) stream.destroy();
    }
  };

  let isSendSettled = false;
  let isRequestSeen = false;
  let isRequestBodySent = false;
  const checkIsBodySent = (): boolean => (isRequestSeen ? isRequestBodySent : streams.every((stream) => stream.readableEnded));

  let handleAbort: (() => void) | null = null;
  if (signal) {
    handleAbort = () => {
      if (checkIsBodySent()) return;
      destroyLiveStreams();
      abortSender();
    };
    signal.addEventListener('abort', handleAbort, { once: true });
    if (signal.aborted) handleAbort();
  }

  let uploadDeadlineError: FileUploadUnfinishedError | null = null;
  const handleUploadExpiry = (reason: string): void => {
    if (isSendSettled || uploadDeadlineError || checkIsBodySent()) return;
    uploadDeadlineError = new FileUploadUnfinishedError(reason);
    destroyLiveStreams();
    abortSender();
  };
  const uploadDeadlineMs = getTelegramUploadDeadlineMs(deadlines.sizeBytes);
  const cancelUploadDeadline = deadlines.startUploadDeadline(
    () => handleUploadExpiry(`the upload did not finish within ${uploadDeadlineMs} ms`),
    uploadDeadlineMs,
  );
  let cancelStallDeadline = () => {};
  const restartStallDeadline = (): void => {
    cancelStallDeadline();
    if (isSendSettled) return;
    cancelStallDeadline = deadlines.startUploadStallDeadline(
      () => handleUploadExpiry(`the upload stalled: nothing was sent for ${telegramUploadStallLimitMs} ms`),
      telegramUploadStallLimitMs,
    );
  };
  const cancelUploadDeadlines = (): void => {
    cancelUploadDeadline();
    cancelStallDeadline();
  };
  restartStallDeadline();

  let responseDeadlineError: Error | null = null;
  let cancelResponseDeadline = () => {};
  const startResponseWait = (): void => {
    cancelUploadDeadlines();
    if (isSendSettled) return;
    const responseDeadlineMs = getTelegramResponseDeadlineMs(deadlines.sizeBytes);
    cancelResponseDeadline = deadlines.startResponseDeadline(() => {
      responseDeadlineError = new Error(
        `Telegram did not respond within ${responseDeadlineMs} ms after the file was sent`,
      );
      abortSender();
    }, responseDeadlineMs);
  };
  const streamsSettled = Promise.all(terminalPromises).then((streamEndStates) => {
    if (!isRequestSeen && streamEndStates.every(Boolean)) startResponseWait();
  });

  try {
    return await watchUploadRequest(
      {
        handleRequestCreated: () => { isRequestSeen = true; },
        handleBodyProgress: restartStallDeadline,
        handleBodySent: () => {
          isRequestBodySent = true;
          startResponseWait();
        },
      },
      send,
    );
  } catch (error) {
    if (uploadDeadlineError) throw uploadDeadlineError;
    if (responseDeadlineError) {
      throw new FileSendDeliveryUnknownError(responseDeadlineError);
    }
    const isConnectionFailure = !checkIsApiError(error) && !checkIsAbortError(error);
    if (isRequestSeen && !isRequestBodySent && isConnectionFailure) {
      throw new FileUploadUnfinishedError(`the connection failed during the upload: ${getSendFailureReason(error)}`);
    }
    throw error;
  } finally {
    isSendSettled = true;
    cancelUploadDeadlines();
    cancelResponseDeadline();
    if (signal && handleAbort) signal.removeEventListener('abort', handleAbort);
    destroyLiveStreams();
    await Promise.all(terminalPromises);
    await streamsSettled;
  }
}

/**
 * Build a fresh retry input without transferring descriptor ownership. Non-empty
 * snapshots use a positional stream capped at the validated end byte; an empty
 * snapshot uses an in-memory empty Readable so later file growth stays invisible.
 */
export function createTelegramFileInput(
  snapshot: FileDescriptorSnapshot,
): TelegramDescriptorInputFile {
  return {
    source: snapshot.sizeBytes === 0
      ? Readable.from(Buffer.alloc(0), { objectMode: false })
      : createReadStream('', {
        fd: snapshot.fd,
        autoClose: false,
        fs: descriptorStreamFs,
        start: 0,
        end: snapshot.sizeBytes - 1,
      }),
    filename: snapshot.filename,
  };
}

/** Narrow the project media union before constructing Telegraf's homogeneous arrays. */
export function checkIsDocumentFileSendMediaGroup(
  mediaGroup: FileSendMediaGroup,
): mediaGroup is FileSendDocumentMediaGroup {
  return mediaGroup.kind === 'document';
}

/** Convert a project-owned descriptor group into fresh Telegraf inputs for one attempt. */
export function createTelegramMediaGroup(
  mediaGroup: FileSendMediaGroup,
): TelegramDescriptorMediaGroup {
  if (checkIsDocumentFileSendMediaGroup(mediaGroup)) {
    const media: TelegramDescriptorInputMediaDocument[] = mediaGroup.media.map((entry) => ({
      type: 'document',
      media: createTelegramFileInput(entry.media),
      ...(entry.caption !== undefined ? { caption: entry.caption } : {}),
    }));
    return media;
  }

  const media = mediaGroup.media.map(
    (entry): TelegramDescriptorInputMediaPhoto | TelegramDescriptorInputMediaVideo => {
      const telegramInput = createTelegramFileInput(entry.media);
      if (entry.type === 'photo') {
        return {
          type: 'photo',
          media: telegramInput,
          ...(entry.caption !== undefined ? { caption: entry.caption } : {}),
        };
      }
      return {
        type: 'video',
        media: telegramInput,
        ...(entry.caption !== undefined ? { caption: entry.caption } : {}),
      };
    },
  );
  return media;
}

/** The bytes an album uploads: what its upload deadline is sized by. */
function getMediaGroupSizeBytes(mediaGroup: FileSendMediaGroup): number {
  let sizeBytes = 0;
  for (const entry of mediaGroup.media) sizeBytes += entry.media.sizeBytes;
  return sizeBytes;
}

/** Extract sent message ids in Telegram response order for `/clear` tracking. */
export function getTelegramMessageIds(
  sent: TelegramMessageId | TelegramMessageId[],
): number[] {
  return Array.isArray(sent)
    ? sent.map((message) => message.message_id)
    : [sent.message_id];
}

/** The first Bot API error code that is the server's own failure, not its answer to the request. */
const serverErrorCodeMin = 500;

/**
 * Preserve API refusals (a 429 among them), a cancellation and an unfinished upload; mark ambiguous initiated sends. A 5xx is one of
 * those: a gateway in front of Telegram may answer it after the file was taken, and a file is never sent again blindly.
 */
function throwTelegramDeliveryError<TError>(
  error: TError,
  isDeliveryInitiated: boolean,
  isAbortForwarded: boolean,
  signal?: AbortSignal,
): never {
  if (error instanceof FileSendDeliveryUnknownError || error instanceof FileUploadUnfinishedError) throw error;
  if (isAbortForwarded && signal) throw getAbortError(signal);
  if (checkIsAbortError(error)) throw error;
  if (checkIsApiError(error) && (getErrorCode(error) ?? 0) >= serverErrorCodeMin) {
    throw new FileSendDeliveryUnknownError(new Error(getSendFailureReason(error)));
  }
  if (checkIsApiError(error) || !isDeliveryInitiated) throw error;
  const cause = error instanceof Error
    ? error
    : new Error('Telegram delivery failed without an error response');
  throw new FileSendDeliveryUnknownError(cause);
}

/**
 * Build the production gateway so every invocation constructs fresh bounded
 * inputs and no attempt settles until all of its streams are terminal.
 */
export function createTelegramFileSendGateway<TTarget>(
  deps: TelegramFileSendGatewayDeps<TTarget>,
): FileSendGateway<TTarget> {
  const startResponseDeadline = deps.startPostUploadResponseDeadline ?? startUploadTimer;
  const startUploadDeadline = deps.startUploadDeadline ?? startUploadTimer;
  const startUploadStallDeadline = deps.startUploadStallDeadline ?? startUploadTimer;
  const getDeadlines = (sizeBytes: number): DeliveryDeadlines => ({
    sizeBytes,
    startUploadDeadline,
    startUploadStallDeadline,
    startResponseDeadline,
  });

  async function executeSingleSend(
    target: TTarget,
    source: FileDescriptorSnapshot,
    caption: string | undefined,
    send: TelegramSingleSend<TTarget>,
    signal?: AbortSignal,
  ): Promise<FileSendGatewayResult> {
    const input = createTelegramFileInput(source);
    const telegrafAbort = createTelegrafAbortBridge();
    let isDeliveryInitiated = false;
    try {
      const sent = await executeWithTerminalStreams(
        [input.source],
        signal,
        telegrafAbort.abort,
        getDeadlines(source.sizeBytes),
        async () => {
          isDeliveryInitiated = true;
          return send(target, input, caption, telegrafAbort.signal);
        },
      );
      return { messageIds: getTelegramMessageIds(sent) };
    } catch (error) {
      throwTelegramDeliveryError(
        error,
        isDeliveryInitiated,
        telegrafAbort.signal.aborted,
        signal,
      );
    }
  }

  return {
    sendPhoto: (target, source, caption, signal) =>
      executeSingleSend(target, source, caption, deps.sendPhoto, signal),
    sendAnimation: (target, source, caption, signal) =>
      executeSingleSend(target, source, caption, deps.sendAnimation, signal),
    sendVideo: (target, source, caption, signal) =>
      executeSingleSend(target, source, caption, deps.sendVideo, signal),
    sendDocument: (target, source, caption, signal) =>
      executeSingleSend(target, source, caption, deps.sendDocument, signal),
    sendMediaGroup: async (target, mediaGroup, signal) => {
      const telegramMediaGroup = createTelegramMediaGroup(mediaGroup);
      const streams = telegramMediaGroup.map((entry) => entry.media.source);
      const telegrafAbort = createTelegrafAbortBridge();
      let isDeliveryInitiated = false;
      try {
        const sent = await executeWithTerminalStreams(
          streams,
          signal,
          telegrafAbort.abort,
          getDeadlines(getMediaGroupSizeBytes(mediaGroup)),
          async () => {
            isDeliveryInitiated = true;
            return deps.sendMediaGroup(
              target,
              telegramMediaGroup,
              telegrafAbort.signal,
            );
          },
        );
        return { messageIds: getTelegramMessageIds(sent) };
      } catch (error) {
        throwTelegramDeliveryError(
          error,
          isDeliveryInitiated,
          telegrafAbort.signal.aborted,
          signal,
        );
      }
    },
  };
}
