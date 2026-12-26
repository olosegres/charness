/**
 * @description Pure decisions for Telegram request intake (request/answer plan
 * S7): WHEN an operator message or a scheduled run in a topic opens a request,
 * and WHAT the request's origin and prompt header say. `bot.ts` applies them at
 * the user entry points (text, voice, file, album, `/schedule`, the scheduler's
 * forward) — never inside the shared prompt choke point, which also carries
 * non-requests (the API-retry "continue" nudge, wake-up reminders, replays).
 */
import type { RequestOrigin } from '../requests/types';
import { buildRequestHeader } from '../requests/requestHeader';
import { requestRequesterAttribute } from '../requests/requestGroup';
import type { TopicView } from '../types';
import { checkAreRequestsEnabled, checkIsStreamShown } from './topicView';

/**
 * @name TopicRequestSource
 * @description The entry point a topic request came through. It is recorded in
 * the origin's attributes and names the request to the agent.
 */
export type TopicRequestSource = 'text' | 'voice' | 'file' | 'album' | 'schedule' | 'scheduledRun';

/** The attribute name the source is stored under in a topic request's origin. */
export const topicRequestSourceAttribute = 'source';

/**
 * The requester a scheduled run is filed under (`requestGroup.ts`): the
 * scheduler, not a person — so a run never merges with, nor is merged into, an
 * operator's open request in the same topic.
 */
export const scheduledRunRequester = 'scheduler';

/**
 * @name TopicRequestIntake
 * @description One prompt entering a topic as a request: the entry point it came
 * through and who raised it — the Telegram user id for an operator entry point
 * ({@link getTopicRequesterId}), {@link scheduledRunRequester} for a scheduled run.
 */
export interface TopicRequestIntake {
  source: TopicRequestSource;
  requesterId: string;
  /** What was sent, for a file or an album: the prompt words it for the agent, a shell is typed the caption alone (`utils/shellInput.ts`). */
  files?: { savedPaths: readonly string[]; caption?: string };
}

/** @description The requester of an operator entry point: the sending Telegram user, by id. */
export function getTopicRequesterId(from: { id: number } | undefined): string {
  return from?.id.toString() ?? '';
}

/** What the agent is told the request came from, per entry point. */
const topicRequestOriginDescriptions: Readonly<Record<TopicRequestSource, string>> = {
  text: 'a message in this topic',
  voice: 'a voice message in this topic',
  file: 'a file sent to this topic',
  album: 'an album sent to this topic',
  schedule: 'a /schedule request in this topic',
  scheduledRun: 'a scheduled run in this topic',
};

/**
 * @description Whether a prompt in a topic opens a request: its view has
 * requests on, and the text is not a slash command forwarded to the agent
 * (`/clear`, `/compact`, … are control tokens, not work the agent owes an answer
 * to). Answers to the agent's own native questions never reach this decision —
 * their routes return before the prompt path.
 */
export function checkShouldOpenTopicRequest(view: TopicView, isSlashCommand: boolean): boolean {
  return checkAreRequestsEnabled(view) && !isSlashCommand;
}

/**
 * @description The origin a topic request is opened with. The requester rides in
 * the attributes: the ledger's merge rule (`requestGroup.ts`) reads it, so two
 * people's messages in one topic never supersede each other.
 */
export function getTopicRequestOrigin(intake: TopicRequestIntake): RequestOrigin {
  return {
    kind: intake.source === 'scheduledRun' ? 'scheduledRun' : 'message',
    attributes: { [topicRequestSourceAttribute]: intake.source, [requestRequesterAttribute]: intake.requesterId },
  };
}

/**
 * @description The header that rides the request's prompt. In the answers-only
 * view the agent is told its plain text and thinking are not shown; in the stream
 * views they are.
 * `supersededRequestIds` are the requester's still-open requests this one
 * replaced — the header asks for only what this one adds. `sender` names the person
 * who wrote the message when that is not the operator (`topic member "Alice Smith"
 * (@alice)`, from `MessageContext.nonOperatorSender`), so the request is never
 * read as the operator's own.
 * A scheduled run's request (the scheduler's own, `src/requests/README.md` § Scheduled runs) asks for an answer only with a result,
 * as the header of a request a fire rides does, and names nothing it replaced: a woken agent with nothing to report stays silent,
 * and in a view with answers every answer is pinned, which notifies.
 */
export function buildTopicRequestHeader(
  requestId: string,
  source: TopicRequestSource,
  view: TopicView,
  supersededRequestIds: readonly string[] = [],
  sender?: string,
): string {
  return buildRequestHeader({
    requestId,
    originDescription: `${topicRequestOriginDescriptions[source]}${sender ? ` from ${sender}` : ''}`,
    isPlainTextHidden: !checkIsStreamShown(view),
    supersededRequestIds,
    isAnswerOnlyWithResult: source === 'scheduledRun',
  });
}

/**
 * @description The prompt a topic request keeps in the ledger (R21) — the one the bot posts AGAIN when the session never took the first post in: after a failed post, a restart, a usage-limit wait. `promptBody` is the message's text with its message
 * context already folded in (reply quote, forwarded mark): a body kept raw would be replayed without them, and a forwarded
 * message would come back as the operator's own words. `sender` is as in {@link buildTopicRequestHeader}.
 */
export function buildTopicRequestPrompt(input: {
  requestId: string;
  source: TopicRequestSource;
  view: TopicView;
  supersededRequestIds: readonly string[];
  promptBody: string;
  sender?: string;
}): string {
  return `${buildTopicRequestHeader(input.requestId, input.source, input.view, input.supersededRequestIds, input.sender)}${input.promptBody}`;
}
