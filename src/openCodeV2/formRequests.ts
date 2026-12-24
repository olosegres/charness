/**
 * @description The requests of an OpenCode 2 server a topic asks besides the built-in question: a tool server's (an MCP
 * elicitation, of the session `global`), asked field by field, and the web search consent (`websearch.provider`, of the asking
 * session). What is open is kept here; the bot shows it, and answers or cancels it through this.
 */

import type { SessionKey } from '../sessionKey';
import { keyToString } from '../sessionKey';
import type { FormRequestAnswerOutcome, ToolServerRequest, WebSearchConsentRequest, WebSearchFormField } from '../types';
import type { FormValue } from '../utils/openCodeFormFlow';
import { checkIsFormShowable } from '../utils/openCodeFormFlow';
import { checkIsOpenCodeV2Error, checkIsSettledForm, type OpenCodeV2Client } from './client';
import type { OpenCodeV2Form } from './events';
import { globalFormSessionId, webSearchFormKind } from './forms';

/** A form is kept in the bot's saved state while it is open; the longest one a chat can show is far shorter. */
const maxFormSize = 32 * 1024;

export interface OpenCodeV2FormRequestPorts {
  connect: () => Promise<{ client: OpenCodeV2Client }>;
  /** The bot closes this form: a later reading of the server's forms does not show it again. */
  noteFormClosed: (formId: string) => void;
  cancelForm: (form: { id: string; sessionID: string }, directory: string) => Promise<void>;
  showToolRequest: (key: SessionKey, request: ToolServerRequest) => void;
  showWebSearchConsent: (key: SessionKey, request: WebSearchConsentRequest) => void;
  showRequestClosed: (key: SessionKey, formId: string) => void;
}

interface OpenRequest {
  key: SessionKey;
  /** The session the form is answered under: `global` for a tool server's. */
  formSessionId: string;
  directory: string;
  /** Set for the web search consent: which of its two forms this is. */
  webSearchField: WebSearchFormField | null;
  /** When it was taken up, to tell it from one a reading of the server's forms began before. */
  sequence: number;
}

/** Was every field of the form read, and is it short enough to be kept? */
function checkIsFormSaveable(form: OpenCodeV2Form): boolean {
  return !form.hasUnreadableField && JSON.stringify(form).length <= maxFormSize;
}

export class OpenCodeV2FormRequests {
  private readonly open = new Map<string, OpenRequest>();
  private sequence = 0;

  constructor(private readonly ports: OpenCodeV2FormRequestPorts) {}

  checkIsOpen(formId: string): boolean {
    return this.open.has(formId);
  }

  /** @description Where the takes stand: read before a listing of the server's forms, and given to {@link noteListed}. */
  getSequence(): number {
    return this.sequence;
  }

  /** @description Take up a tool server's form for the topic; `false` when the bot cannot show it whole. */
  takeToolRequest(key: SessionKey, form: OpenCodeV2Form, directory: string): boolean {
    if (!checkIsFormSaveable(form) || !checkIsFormShowable(form.fields)) return false;
    this.take(form.id, { key, formSessionId: form.sessionID, directory, webSearchField: null });
    this.ports.showToolRequest(key, {
      formId: form.id,
      server: form.metadata?.server ?? '',
      message: form.metadata?.message ?? null,
      title: form.title ?? null,
      fields: form.fields,
      directory,
    });
    return true;
  }

  /** @description Take up the web search consent; `false` for a form that is not one the bot knows. */
  takeWebSearchConsent(key: SessionKey, form: OpenCodeV2Form, directory: string): boolean {
    if (form.metadata?.kind !== webSearchFormKind || !checkIsFormSaveable(form) || form.fields.length !== 1) return false;
    const [field] = form.fields;
    const options = field.options ?? [];
    if ((field.key !== 'choice' && field.key !== 'provider') || options.length === 0) return false;
    this.take(form.id, { key, formSessionId: form.sessionID, directory, webSearchField: field.key });
    this.ports.showWebSearchConsent(key, {
      formId: form.id,
      directory,
      field: field.key,
      title: form.title ?? field.title ?? '',
      description: field.description ?? '',
      options: options.map(({ value, label }) => ({ value, label })),
    });
    return true;
  }

  /** @description A request the bot showed before it restarted: it stays the topic's, and is not asked anew. */
  hold(key: SessionKey, request: { formId: string; directory: string }): void {
    if (this.open.has(request.formId)) return;
    this.take(request.formId, { key, formSessionId: globalFormSessionId, directory: request.directory, webSearchField: null });
  }

  /** @description The server closed a form (an answer elsewhere, a cancel): the topic is told. */
  noteClosed(formId: string): void {
    const request = this.open.get(formId);
    if (!request) return;
    this.open.delete(formId);
    this.ports.showRequestClosed(request.key, formId);
  }

  /** @description A folder's forms were read: one taken up before the reading and not among them is closed. */
  noteListed(directory: string, formIds: ReadonlySet<string>, sequenceBefore: number): void {
    for (const [formId, request] of this.open) {
      if (request.directory === directory && request.sequence <= sequenceBefore && !formIds.has(formId)) this.noteClosed(formId);
    }
  }

  /** @description The server is gone for good: nothing can be answered any more, and nothing is left to cancel. */
  closeAll(): void {
    for (const formId of [...this.open.keys()]) this.noteClosed(formId);
  }

  /** @description The topic's turn is stopped: what it asked is cancelled; nothing else would end a tool server's wait. */
  cancelOfTopic(key: SessionKey): void {
    const conversation = keyToString(key);
    for (const [formId, request] of this.open) {
      if (keyToString(request.key) !== conversation) continue;
      void this.cancel(formId);
      this.ports.showRequestClosed(request.key, formId);
    }
  }

  /** @description The web search forms that wait now, each with the topic that asks. */
  getWebSearchForms(): Array<{ formId: string; field: WebSearchFormField; key: SessionKey }> {
    return [...this.open].flatMap(([formId, request]) => (request.webSearchField === null ? [] : [{ formId, field: request.webSearchField, key: request.key }]));
  }

  /** @description Send the answer: `closed` when the server has the form closed already, `refused` when it does not take the values. */
  async answer(formId: string, answer: Record<string, FormValue>): Promise<FormRequestAnswerOutcome> {
    const request = this.open.get(formId);
    if (!request) return 'closed';
    this.ports.noteFormClosed(formId);
    try {
      const { client } = await this.ports.connect();
      await client.replyForm(request.formSessionId, formId, answer, { locationDirectory: request.formSessionId === globalFormSessionId ? request.directory : undefined });
    } catch (error) {
      if (checkIsSettledForm(error)) {
        this.open.delete(formId);
        return 'closed';
      }
      if (checkIsOpenCodeV2Error(error, 400, 'FormInvalidAnswerError')) return 'refused';
      throw error;
    }
    this.open.delete(formId);
    return 'sent';
  }

  /** @description Cancel an open request; asks again until the server has it closed. */
  async cancel(formId: string): Promise<void> {
    const request = this.open.get(formId);
    if (!request) return;
    this.open.delete(formId);
    await this.ports.cancelForm({ id: formId, sessionID: request.formSessionId }, request.directory);
  }

  private take(formId: string, request: Omit<OpenRequest, 'sequence'>): void {
    this.sequence += 1;
    this.open.set(formId, { ...request, sequence: this.sequence });
  }
}
