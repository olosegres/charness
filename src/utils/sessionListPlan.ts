import type { Translate } from '../i18n';
import type { AgentSessionList } from '../types';
import { cutButtonLabel } from './cutButtonLabel';
import { formatAgo } from './updateScreenPlan';

/**
 * @description Pure plan of the `/sessions` list: the operator reads the topic's past conversations and goes back to one by its button or
 * by typing its number. A line of the text holds the title and how long ago it was used; a button repeats only the line's number and the
 * title, so that it fits a phone and two titles that start alike stay apart. An account whose conversations could not be read is named
 * under the list, so that a conversation missing here is not taken for lost.
 */

/** A longer title is cut: on the button to fit a phone's width, in the text so that ten conversations still fit its screen. */
const buttonTitleMaxChars = 32;
const lineTitleMaxChars = 40;

/** The button of the conversation at a position in the list; `bot.ts` handles `resume_<index>`. */
const resumeCallbackPrefix = 'resume_';

export interface SessionListButton {
  text: string;
  data: string;
}

export interface SessionList {
  text: string;
  /** One per conversation, in the order of the text's lines. */
  buttons: SessionListButton[];
}

/** The line under the list for the accounts that could not be read; `''` when all were. */
function formatUnreadAccounts(accounts: readonly string[], translate: Translate): string {
  return accounts.map((name) => `\n\n${translate('session.account_unread', { name })}`).join('');
}

/** @description What `/sessions` says when it lists none; with an account unread, only of the others that there are none. */
export function formatNoSessions(unreadAccounts: readonly string[], translate: Translate): string {
  return `${translate(unreadAccounts.length === 0 ? 'session.none' : 'session.noneInReadAccounts')}${formatUnreadAccounts(unreadAccounts, translate)}`;
}

/** @description The list of `sessions` (all of them are shown) of the agent named `agentLabel`, as of `now`. */
export function buildSessionList({ sessions, unreadAccounts }: AgentSessionList, agentLabel: string, now: number, translate: Translate): SessionList {
  const entries = sessions.map((session, index) => ({
    number: index + 1,
    title: session.title || session.id,
    ago: formatAgo(now - session.updatedAt.getTime(), translate),
  }));
  const lines = entries.map(({ number, title, ago }) => `${number}. ${cutButtonLabel(title, lineTitleMaxChars)} (${ago})`);
  const numbers = sessions.length === 1 ? '1' : `1–${sessions.length}`;
  return {
    text: [translate('session.list_header', { label: agentLabel }), ...lines, '', translate('session.list_footer', { numbers })].join('\n') + formatUnreadAccounts(unreadAccounts, translate),
    buttons: entries.map(({ number, title }, index) => ({
      text: `${number}. ${cutButtonLabel(title, buttonTitleMaxChars)}`,
      data: `${resumeCallbackPrefix}${index}`,
    })),
  };
}
