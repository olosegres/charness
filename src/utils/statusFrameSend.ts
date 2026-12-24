/**
 * @description The send of a topic's «🔧 tool» / «working…» status frame, held so that a delete of the frame can take it back. A frame
 * waits for its turn in the send queue (one send per 2 s in the whole process), and what replaces it — the agent's text, its answer —
 * usually comes within that wait. A delete that only marks such a frame stale lets it be posted, then deletes it one send AFTER the
 * message queued behind it: the line stands above a pinned answer for seconds.
 *
 * The «•••» thinking line and the sub-agent line, which are cleared the same way, keep their sends in slots of their own.
 */

/** @name StatusFrameSend @description One frame's send that has not ended yet. */
export interface StatusFrameSend {
  controller: AbortController;
  /** Resolves when the send is over, the delete of a frame that was posted too late included; never rejects. */
  settled: Promise<void>;
}

/** @name StatusFrameSendSlot @description Where a topic keeps the running send of one of its transient lines; `null` = none. */
export interface StatusFrameSendSlot {
  statusFrameSend: StatusFrameSend | null;
}

/** @description Run one frame's `send` with the signal a delete aborts it by. Resolves and rejects as `send` does. */
export async function runStatusFrameSend<T>(slot: StatusFrameSendSlot, send: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const sending = send(controller.signal);
  const frameSend: StatusFrameSend = { controller, settled: sending.then(() => undefined, () => undefined) };
  slot.statusFrameSend = frameSend;
  try {
    return await sending;
  } finally {
    if (slot.statusFrameSend === frameSend) slot.statusFrameSend = null;
  }
}

/**
 * @description Take back the topic's running frame send, if any: a frame still waiting for its turn is never posted, nor is a waiting
 * edit of one on screen made. Resolves once the send is over — one already on its way to Telegram has then been posted AND deleted, so
 * what is sent next stands below no frame.
 *
 * A frame that still waits costs the caller nothing. One on its way costs its delete's turn in the send queue: the delete now goes
 * before the caller's next send, which leaves one send later (2 s at the production pace).
 */
export function takeBackStatusFrameSend(slot: StatusFrameSendSlot): Promise<void> {
  const running = slot.statusFrameSend;
  if (running === null) return Promise.resolve();
  running.controller.abort();
  return running.settled;
}
