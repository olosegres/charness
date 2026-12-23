import type { SessionKey } from '../sessionKey';
import type { PostToSessionOptions, PostToSessionResult, SessionPromptText } from '../postToSession';
import type { RequestWakeUpEngine } from './wakeUpEngine';
import type { QueueRequestKind } from '../trackers/projectBalance';

/**
 * @description What a tracker conversation's request prompt and issue update do once handed to the session post: the post itself,
 * then the wake-up engine's part — watch the turn the prompt started, hand a failed post to the retries (R28), or, for a requester's
 * comment HELD over a usage-limit wait, record that the request owes an answer from now on (`notePersonInputHeld`: no turn starts
 * for it until the wait ends, and the turn that carries it then must be read against what the request owes). The turn is watched
 * INSIDE the post, right after the write (`afterForward`): a reminder the post delivers after it then joins a turn this request
 * started, so a job the agent arms in it is armed under this request (`requests/README.md` § Turn starts). A module of its own,
 * over ports, so every branch is tested for real; `bot.ts` wires the shared session post and the engine.
 */

/** The wake-up engine's part in posting a tracker turn. */
export type TrackerTurnEngine = Pick<RequestWakeUpEngine, 'trackForwardedTurn' | 'notePostFailed' | 'notePersonInputHeld'>;

export interface TrackerTurnPosterPorts {
  /** The shared session post (`postToSession`) of this conversation's adapter; `afterForward` watches the turn the write started. */
  post: (key: SessionKey, prompt: SessionPromptText, options: Pick<PostToSessionOptions, 'afterForward' | 'pauseItem'>) => Promise<PostToSessionResult>;
  /** A person's message restarts the idle countdown like a topic's message does (and lifts the todo reminder's silence). */
  notePersonActivity: (key: SessionKey) => void;
  /** The wake-up engine, read at call time: it is built after the connector's deps. */
  getEngine: () => TrackerTurnEngine | null;
  /**
   * A person's comment reached request `requestId` (forwarded or held): its `lastPersonWordAt` is stamped — for 30 min it protects the
   * work from a task pause (`trackers/priorityPause.ts`). Absent: nothing stamped.
   */
  notePersonWord?: (key: SessionKey, requestId: string) => Promise<void>;
  /**
   * The balancer's offer post (S4c): the bot's own wake — it awaits its account's turn in the wake queue and is no person's activity.
   * `checkIsStillDue` reads whether its request is still open. Absent: the poster posts no queue request.
   */
  postBotWake?: (key: SessionKey, prompt: SessionPromptText, options: Pick<PostToSessionOptions, 'afterForward' | 'checkIsStillDue' | 'pauseItem'>) => Promise<PostToSessionResult>;
  /** Whether request `requestId` is still open: an offer its issue's start closed meanwhile is dropped unwritten. */
  checkIsRequestOpen?: (requestId: string) => boolean;
  /**
   * Before a queue run: a live process that runs a bot-MCP tool list older than the bot's (adopted across an update, so without
   * `task_queue` / `task_queue_decide`) is stopped when idle, so the post's own ensure resumes it with the current tools. Never rejects.
   */
  refreshStaleToolList?: (key: SessionKey) => Promise<void>;
}

export interface TrackerTurnPoster {
  /** Post a request's prompt; a failure is handed to the engine's post retries and thrown back to the connector. */
  postRequest: (key: SessionKey, requestId: string, prompt: SessionPromptText) => Promise<void>;
  /** Post an issue update for the request `getTargetRequestId` names (read once the update is written); opens no request. */
  postUpdate: (key: SessionKey, prompt: SessionPromptText, getTargetRequestId: () => string) => Promise<void>;
  /**
   * Post a queue request's prompt (S4c), the stale tool list refreshed first: a reply is a person's request ({@link postRequest}: a
   * failed post is retried, R28); an offer is the bot's own wake, and a failed one is only thrown back — the connector fails the offer
   * and closes its request.
   */
  postQueueRequest: (key: SessionKey, requestId: string, prompt: SessionPromptText, kind: QueueRequestKind) => Promise<void>;
}

function getPostFailureMessage(posted: Extract<PostToSessionResult, { ok: false }>): string {
  return posted.reason === 'forward-failed' ? posted.error : `session ${posted.reason}`;
}

export function createTrackerTurnPoster(ports: TrackerTurnPosterPorts): TrackerTurnPoster {
  const postRequest: TrackerTurnPoster['postRequest'] = async (key, requestId, prompt) => {
    ports.notePersonActivity(key);
    // A held request is tracked when the wait's resume, or else its next wake-up, posts its prompt (R21): it has no answer yet,
    // so it owes one the whole time.
    const posted = await ports.post(key, prompt, {
      afterForward: async () => { await ports.getEngine()?.trackForwardedTurn(key, requestId, { isRequestPrompt: true }); },
      pauseItem: { kind: 'request', requestId },
    });
    if (!posted.ok) {
      // R28: retried at about 1, 5 and 15 min, outside the wake-up cap.
      await ports.getEngine()?.notePostFailed(key, requestId);
      throw new Error(getPostFailureMessage(posted));
    }
  };
  return {
    postRequest,
    postUpdate: async (key, prompt, getTargetRequestId) => {
      ports.notePersonActivity(key);
      await ports.notePersonWord?.(key, getTargetRequestId());
      // A requester's comment carries a person's words: forwarded, the turn it starts owes them an answer; held, they are owed already.
      const posted = await ports.post(key, prompt, {
        afterForward: async () => { await ports.getEngine()?.trackForwardedTurn(key, getTargetRequestId(), { isRequestPrompt: false, isPersonInput: true }); },
        pauseItem: { kind: 'update', requestId: getTargetRequestId() },
      });
      // A failure goes back to the connector, which decides the comment again.
      if (!posted.ok) throw new Error(getPostFailureMessage(posted));
      if (posted.isHeld) await ports.getEngine()?.notePersonInputHeld(key, getTargetRequestId());
    },
    postQueueRequest: async (key, requestId, prompt, kind) => {
      await ports.refreshStaleToolList?.(key);
      if (kind === 'reply') {
        await postRequest(key, requestId, prompt);
        return;
      }
      if (!ports.postBotWake) throw new Error('no bot-wake post for a queue offer');
      const posted = await ports.postBotWake(key, prompt, {
        afterForward: async () => { await ports.getEngine()?.trackForwardedTurn(key, requestId, { isRequestPrompt: true }); },
        checkIsStillDue: () => ports.checkIsRequestOpen?.(requestId) ?? true,
        pauseItem: { kind: 'request', requestId },
      });
      if (!posted.ok) throw new Error(getPostFailureMessage(posted));
    },
  };
}
