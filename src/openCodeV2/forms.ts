/**
 * @description The forms of the OpenCode 2 backend, pure. A form is how the server asks a person: the agent's built-in `question`
 * tool makes one (`metadata.kind` is `question`, one field per question), and so does a tool server that asks for input (the
 * session `global`). A built-in question becomes the bot's question; which topic another form belongs to is decided here too.
 */

import type { OpenCodePendingQuestion } from '../types';
import type { OpenCodeV2Form } from './events';

/** The session of a tool server's form: the server cannot tell which conversation's call asked. */
export const globalFormSessionId = 'global';

/** `metadata.kind` of the form the built-in web search asks until a provider is chosen. */
export const webSearchFormKind = 'websearch.provider';

/** What the asker is told of a form the bot cancels: the turn goes on with it. */
export const openCodeV2RefusedFormMessage = '[Charness] The chat cannot show this request, so it was cancelled. Go on without it.';

/** A built-in question that waits: what the bot shows, and where the answers go. */
export interface OpenCodeV2Question extends OpenCodePendingQuestion {
  /** The session that asks: the topic's own, or a sub-agent's of it. */
  formSessionId: string;
  /** The form's field of each question, in their order. */
  fields: Array<{ key: string; isList: boolean }>;
}

/**
 * @description The question a form asks; `null` when it is no built-in question, or has a field the bot cannot read: a question is
 * shown whole or not at all.
 */
export function readOpenCodeV2Question(form: OpenCodeV2Form): OpenCodeV2Question | null {
  if (form.metadata?.kind !== 'question' || form.sessionID === globalFormSessionId) return null;
  if (form.hasUnreadableField || form.fields.length === 0) return null;
  if (!form.fields.every((field) => field.type === 'string' || field.type === 'multiselect')) return null;
  return {
    requestId: form.id,
    formSessionId: form.sessionID,
    fields: form.fields.map((field) => ({ key: field.key, isList: field.type === 'multiselect' })),
    questions: form.fields.map((field) => ({
      question: field.description ?? field.title ?? field.key,
      header: field.title ?? '',
      options: (field.options ?? []).map((option) => ({ label: option.label, description: option.description ?? '' })),
      ...(field.type === 'multiselect' ? { multiple: true } : {}),
    })),
  };
}

/** @description The reply's `answer`: each question's answers under its field; one that got none is left out («Unanswered»). */
export function buildOpenCodeV2FormAnswer(question: OpenCodeV2Question, answers: readonly string[][]): Record<string, string | string[]> {
  return Object.fromEntries(question.fields.flatMap(({ key, isList }, index): Array<[string, string | string[]]> => {
    const given = answers[index] ?? [];
    if (given.length === 0) return [];
    return [[key, isList ? given : given.join(', ')]];
  }));
}

/**
 * @description Is one of these running tool calls the server's? A direct call is named `<server>_<tool>`, a call of `execute`
 * `<server>.<tool>`; the server's name is spelled as the model's tools spell it.
 */
export function checkIsToolServerCall(server: string, directCalls: readonly string[], nestedCalls: readonly string[]): boolean {
  const spelled = server.replace(/[^a-zA-Z0-9_-]/g, '_');
  return directCalls.some((name) => name.startsWith(`${spelled}_`)) || nestedCalls.some((name) => name.startsWith(`${spelled}.`));
}

/**
 * @description The topic a tool server's form belongs to, of those in its folder: the one whose running call is that server's,
 * else the only one at work; `null` when they cannot be told apart.
 */
export function pickOpenCodeV2FormTopic<TTopic>(topics: ReadonlyArray<{ topic: TTopic; isCallingServer: boolean; isWorking: boolean }>): TTopic | null {
  const calling = topics.filter((entry) => entry.isCallingServer);
  const candidates = calling.length > 0 ? calling : topics.filter((entry) => entry.isWorking);
  return candidates.length === 1 ? candidates[0].topic : null;
}
