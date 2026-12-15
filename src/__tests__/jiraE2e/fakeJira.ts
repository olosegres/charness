import * as http from 'http';
import { z } from 'zod';
import { adfNodeSchema, type AdfDocument, type AdfNode } from '../../connectors/jira/adf';
import type { JiraAccount } from '../../connectors/jira/client';

/**
 * @description A Jira Cloud stand-in for the process-level end-to-end test
 * (Jira connector plan J7): a `node:http` server on loopback serving the REST
 * calls the connector makes, over an in-memory model of issues, changelogs and
 * comments. The test plays the requester by changing the model directly
 * ({@link FakeJira.assignIssue}), the way a person would in Jira; the connector
 * sees it only through the API. The search ignores its JQL on purpose and
 * returns EVERY issue, so the connector's own re-check (D13) is what keeps an
 * issue of another project out. Like real Jira it answers 401 to any other
 * credentials than the AI account's, and 400 to a comment body that is not a
 * valid ADF document (an empty text node included). Groups ({@link FakeJira.addGroup})
 * are served by `group/bulk` (by exact name) and `group/member` (paged).
 *
 * Attachments are Jira Cloud's too: an upload (`POST …/attachments`, multipart) needs the `X-Atlassian-Token: no-check`
 * header (403 without it) and is listed as the AI account's; `GET /attachment/content/{id}` answers with the file itself
 * when asked `redirect=false` and otherwise redirects (303) to the attachment's media file — the address an ADF `media`
 * node's id is read from — on another host; `GET /attachment/meta` states the upload limit.
 *
 * Comment threads are Jira Cloud's: a comment posted with a `parentId` is a reply in the thread of that TOP-LEVEL comment
 * (answered with `parentId` as a number, as Jira does); a reply to a reply, or to a comment the issue never had, is
 * refused with Jira's own 400 — a deleted top-level comment still takes replies while its thread has some (measured).
 *
 * The search keeps ignoring its JQL — except for the mention branch (`comment ~ currentUser()`): a JQL
 * that carries it is answered as Jira answers it — the issues assigned to the AI account in the listed
 * statuses, and the issues with a comment that holds a mention node of the AI account and changed within
 * the window — so a connector that forgot the branch finds no mention. Every change of an issue moves its
 * `updated` (strictly forward), as in Jira.
 *
 * A comment edit by the connector (`PUT …/comment/{id}`, the answer sink keeping a request's progress note up to date) is the AI
 * account's own edit: the comment's text, `updated` and `updateAuthor` change and the issue's `updated` moves, as in Jira. The
 * test can make the next edits fail ({@link FakeJira.editRefusals}); every edit is kept in {@link FakeJira.editRequests}.
 *
 * Priorities are Jira Cloud's default scheme ({@link fakeJiraPriorities}, Highest … Lowest), listed by `GET /priority/search` (paged)
 * in that order; an issue has none until the test sets one ({@link FakeJira.setPriority}: a changelog entry, `updated` moves).
 */

export interface FakeJiraStatus {
  id: string;
  name: string;
}

/** One of the site's priorities, as `GET /priority/search` and an issue's `priority` field name it. */
export interface FakeJiraPriority {
  id: string;
  name: string;
}

/** The site's priorities in its order, highest first: Jira Cloud's default scheme (its ids too). */
export const fakeJiraPriorities: readonly FakeJiraPriority[] = [
  { id: '1', name: 'Highest' },
  { id: '2', name: 'High' },
  { id: '3', name: 'Medium' },
  { id: '4', name: 'Low' },
  { id: '5', name: 'Lowest' },
];

export interface FakeJiraComment {
  id: string;
  author: JiraAccount;
  created: string;
  body: AdfDocument;
  /** Set by an edit ({@link FakeJira.editComment}). */
  updated?: string;
  updateAuthor?: JiraAccount;
  /** A reply's thread: its top-level comment's id — a number, as Jira sends it. */
  parentId?: number;
}

/** A file attached to an issue; `content` is what the download answers with. */
export interface FakeJiraAttachment {
  id: string;
  filename: string;
  mimeType: string;
  content: Buffer;
  /** Who uploaded it; the issue's reporter when absent. */
  author?: JiraAccount;
  /** When it was attached; the issue's creation when absent. */
  created?: string;
}

/** The media file an attachment's content redirects to, as a UUID derived from its id. */
export function getFakeMediaId(attachmentId: string): string {
  return `00000000-0000-4000-8000-${attachmentId.padStart(12, '0')}`;
}

interface FakeJiraGroup {
  groupId: string;
  name: string;
  members: JiraAccount[];
}

interface FakeJiraChangelogItem {
  field: string;
  fieldId: string;
  from: string | null;
  to: string | null;
}

interface FakeJiraHistory {
  id: string;
  created: string;
  author: JiraAccount;
  items: FakeJiraChangelogItem[];
}

export interface FakeJiraIssue {
  id: string;
  key: string;
  summary: string;
  description: string;
  statusId: string;
  assignee: JiraAccount | null;
  reporter: JiraAccount;
  created: string;
  /** Moves forward with every change of the issue: a comment added, edited or deleted, the description, the assignee. */
  updated: string;
  histories: FakeJiraHistory[];
  comments: FakeJiraComment[];
  attachments: FakeJiraAttachment[];
  /** One of {@link fakeJiraPriorities}; `null` — the issue has no priority. */
  priorityId: string | null;
}

/** What a new issue is made of; the rest is filled in as Jira would. */
export type FakeJiraNewIssue = Pick<FakeJiraIssue, 'key' | 'summary' | 'description' | 'statusId' | 'reporter'>;

export interface FakeJiraOptions {
  aiAccount: JiraAccount;
  /** The only basic-auth credentials accepted — the AI account's email and API token. */
  credentials: { email: string; apiToken: string };
  /** Every project's statuses (one issue type). */
  statuses: FakeJiraStatus[];
}

/** What the connector sends in a request body — only the fields the fake reads. */
interface FakeJiraRequestBody {
  expand?: string;
  body?: AdfDocument;
  /** A comment posted as a reply: the thread's top-level comment id, as a string or a number. */
  parentId?: string | number;
  accountId?: string;
  jql?: string;
}

/** A person's comment or edit: who it mentions (each a real ADF mention node, first in the paragraph, as the editor writes them). */
export interface FakeJiraCommentOptions {
  mentions?: JiraAccount[];
  /** Post it as a reply in the thread of this top-level comment. */
  parentId?: string;
}

/** The mention clause of the connector's poll JQL, and the pieces the fake reads out of that JQL. */
const mentionClause = 'comment ~ currentUser()';
const mentionWindowRe = /updated >= -(\d+)m/;
const assignedStatusesRe = /assignee = currentUser\(\) AND status in \(([^)]*)\)/;
const msPerMinute = 60 * 1000;

const jsonContentType = 'application/json';
const restPrefix = '/rest/api/3';
/** The connector's poll, as {@link FakeJira.requestLog} records it. */
export const fakeJiraSearchRequest = `POST ${restPrefix}/search/jql`;

/** A comment body as Jira validates it: an ADF document. */
const commentBodySchema = z.object({ type: z.literal('doc'), version: z.literal(1), content: z.array(adfNodeSchema) });

function createAdfParagraph(text: string, mentions: readonly JiraAccount[] = []): AdfDocument {
  const mentionNodes: AdfNode[] = mentions.flatMap((account) => [
    { type: 'mention', attrs: { id: account.accountId, text: `@${account.displayName ?? account.accountId}` } },
    { type: 'text', text: ' ' },
  ]);
  return { type: 'doc', version: 1, content: [{ type: 'paragraph', content: [...mentionNodes, { type: 'text', text }] }] };
}

/** Does any mention node in `nodes` carry `accountId`? */
function checkHasMentionOf(nodes: readonly AdfNode[], accountId: string): boolean {
  return nodes.some((node) => (node.type === 'mention' && node.attrs?.id === accountId) || checkHasMentionOf(node.content ?? [], accountId));
}

/** ADF refuses an empty text node (`minLength: 1`). */
function checkHasEmptyTextNode(nodes: readonly AdfNode[]): boolean {
  return nodes.some((node) => (node.type === 'text' && !node.text) || checkHasEmptyTextNode(node.content ?? []));
}

export class FakeJira {
  private readonly server: http.Server;
  private readonly issues = new Map<string, FakeJiraIssue>();
  private readonly groups = new Map<string, FakeJiraGroup>();
  private nextHistoryId = 1000;
  private nextCommentId = 5000;
  private nextAttachmentId = 9000;
  /** The last `updated` handed out (epoch ms): the next one is always later, so two changes in one millisecond still differ. */
  private lastUpdatedMs = 0;
  /** `METHOD path` of every request, in order. */
  readonly requestLog: string[] = [];
  /** Issues whose assignee the connector may not change (Jira refuses, as for a person who cannot be assigned there): a hand-back fails. */
  readonly refusedAssigneeIssueKeys = new Set<string>();
  /** The site's upload limit in bytes, as `GET /attachment/meta` states it. */
  attachmentUploadLimitBytes = 10 * 1024 * 1024;
  /** The status each next comment edit is refused with, in order (404: the comment is gone, 400, 403); an edit takes the next one, and succeeds once the list is empty. */
  editRefusals: number[] = [];
  /** Every comment edit the connector sent, in order — the query parameter that says whether anyone is notified included. */
  readonly editRequests: Array<{ issueKey: string; commentId: string; notifyUsers: string | null }> = [];

  constructor(private readonly options: FakeJiraOptions) {
    this.server = http.createServer((request, response) => {
      // A fake that throws must answer, not take the test process down with an unhandled rejection.
      this.handle(request, response).catch((error: Error) => {
        if (!response.headersSent) response.writeHead(500, { 'content-type': jsonContentType });
        response.end(JSON.stringify({ errorMessages: [`fake Jira failed: ${error.message}`] }));
      });
    });
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    if (address === null || typeof address === 'string') throw new Error('fake Jira is not listening on a TCP port');
    return `http://127.0.0.1:${address.port}`;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  /** @description A group of the site with its active members; its id is not its name, as in Jira. */
  addGroup(name: string, members: JiraAccount[]): void {
    this.groups.set(name, { groupId: `group-id-${this.groups.size + 1}`, name, members });
  }

  /** @description A new issue, unassigned, as its reporter created it. */
  createIssue(issue: FakeJiraNewIssue): void {
    const created = new Date().toISOString();
    this.issues.set(issue.key, {
      ...issue,
      id: (this.issues.size + 1).toString(),
      assignee: null,
      created,
      updated: created,
      histories: [],
      comments: [],
      attachments: [],
      priorityId: null,
    });
  }

  /** @description Give the issue the site's priority `priorityName`, as `author` does in Jira: a changelog entry, and `updated` moves. */
  setPriority(issueKey: string, priorityName: FakeJiraPriority['name'], author: JiraAccount): void {
    const priority = fakeJiraPriorities.find((candidate) => candidate.name === priorityName);
    if (!priority) throw new Error(`fake Jira has no priority ${priorityName}`);
    const issue = this.getIssue(issueKey);
    this.addHistory(issue, author, { field: 'priority', fieldId: 'priority', from: issue.priorityId, to: priority.id });
    issue.priorityId = priority.id;
    this.touch(issue);
  }

  /** @description A comment by a person (not the AI account) — what a requester writes on the issue. Resolves its id. */
  addComment(issueKey: string, author: JiraAccount, text: string, options: FakeJiraCommentOptions = {}): string {
    this.nextCommentId += 1;
    const id = this.nextCommentId.toString();
    const issue = this.getIssue(issueKey);
    issue.comments.push({
      id,
      author,
      created: new Date().toISOString(),
      body: createAdfParagraph(text, options.mentions),
      ...(options.parentId === undefined ? {} : { parentId: Number(options.parentId) }),
    });
    this.touch(issue);
    return id;
  }

  /**
   * Jira's refusal of a reply whose thread it does not have — a reply to a reply, or to a comment the issue never had
   * (a deleted top-level comment still takes replies while its thread holds some); `null` when the thread takes it.
   */
  private getThreadRefusal(issue: FakeJiraIssue, parentId: string): string | null {
    const parent = issue.comments.find((comment) => comment.id === parentId);
    const hasReplies = issue.comments.some((comment) => comment.parentId === Number(parentId));
    if ((parent && parent.parentId === undefined) || (!parent && hasReplies)) return null;
    return 'Parent comment not found, and no child comments exist. Cannot create new child comments.';
  }

  /** @description Edit a comment's text as `editor` does: `updated` and `updateAuthor` move, the author and date stay. */
  editComment(issueKey: string, commentId: string, text: string, editor: JiraAccount, options: FakeJiraCommentOptions = {}): void {
    const issue = this.getIssue(issueKey);
    const comment = issue.comments.find((candidate) => candidate.id === commentId);
    if (!comment) throw new Error(`fake Jira has no comment ${commentId} on ${issueKey}`);
    comment.body = createAdfParagraph(text, options.mentions);
    comment.updated = new Date().toISOString();
    comment.updateAuthor = editor;
    this.touch(issue);
  }

  deleteComment(issueKey: string, commentId: string): void {
    const issue = this.getIssue(issueKey);
    issue.comments = issue.comments.filter((comment) => comment.id !== commentId);
    this.touch(issue);
  }

  setDescription(issueKey: string, description: string): void {
    const issue = this.getIssue(issueKey);
    issue.description = description;
    this.touch(issue);
  }

  /** @description Attach a file to an issue; its id is unique across the site, as Jira's are. */
  addAttachment(issueKey: string, file: Omit<FakeJiraAttachment, 'id'>): string {
    this.nextAttachmentId += 1;
    const id = this.nextAttachmentId.toString();
    this.getIssue(issueKey).attachments.push({ id, ...file });
    return id;
  }

  /** @description Assign the issue, recording the change in its changelog under `author`. */
  assignIssue(issueKey: string, assignee: JiraAccount, author: JiraAccount): void {
    const issue = this.getIssue(issueKey);
    this.addHistory(issue, author, { field: 'assignee', fieldId: 'assignee', from: issue.assignee?.accountId ?? null, to: assignee.accountId });
    issue.assignee = assignee;
    this.touch(issue);
  }

  /** The issue changed: its `updated` moves forward, never to a time it already had. */
  private touch(issue: FakeJiraIssue): void {
    this.lastUpdatedMs = Math.max(Date.now(), this.lastUpdatedMs + 1);
    issue.updated = new Date(this.lastUpdatedMs).toISOString();
  }

  /**
   * What the search returns for `jql`: every issue (the connector's own re-check is under test), or — when the
   * JQL carries the mention branch — what Jira would return for it.
   */
  private getSearchedIssues(jql: string | undefined): FakeJiraIssue[] {
    const issues = [...this.issues.values()];
    if (jql === undefined || !jql.includes(mentionClause)) return issues;
    const windowMinutes = Number(mentionWindowRe.exec(jql)?.[1]);
    if (!Number.isFinite(windowMinutes)) throw new Error(`fake Jira: no "updated >= -<n>m" next to the mention clause in ${jql}`);
    const statusIds = (assignedStatusesRe.exec(jql)?.[1] ?? '').split(',').map((statusId) => statusId.trim().replace(/^"|"$/g, '')).filter(Boolean);
    const windowStartMs = Date.now() - windowMinutes * msPerMinute;
    return issues.filter((issue) => {
      const isAssigned = issue.assignee?.accountId === this.options.aiAccount.accountId && statusIds.includes(issue.statusId);
      const isMentioned = Date.parse(issue.updated) >= windowStartMs
        && issue.comments.some((comment) => checkHasMentionOf(comment.body.content, this.options.aiAccount.accountId));
      return isAssigned || isMentioned;
    });
  }
  getIssue(issueKey: string): FakeJiraIssue {
    const issue = this.issues.get(issueKey);
    if (!issue) throw new Error(`fake Jira has no issue ${issueKey}`);
    return issue;
  }

  private addHistory(issue: FakeJiraIssue, author: JiraAccount, changelogItem: FakeJiraChangelogItem): void {
    this.nextHistoryId += 1;
    issue.histories.push({ id: this.nextHistoryId.toString(), created: new Date().toISOString(), author, items: [changelogItem] });
  }

  private getExpectedAuthorization(): string {
    const { email, apiToken } = this.options.credentials;
    return `Basic ${Buffer.from(`${email}:${apiToken}`).toString('base64')}`;
  }

  private getIssueJson(issue: FakeJiraIssue, isChangelogExpanded: boolean): object {
    return {
      id: issue.id,
      key: issue.key,
      fields: {
        summary: issue.summary,
        status: this.options.statuses.find((status) => status.id === issue.statusId),
        assignee: issue.assignee,
        reporter: issue.reporter,
        creator: issue.reporter,
        created: issue.created,
        updated: issue.updated,
        description: createAdfParagraph(issue.description),
        comment: { total: issue.comments.length, comments: issue.comments },
        attachment: issue.attachments.map((attachment) => this.getAttachmentJson(issue, attachment)),
        priority: fakeJiraPriorities.find((priority) => priority.id === issue.priorityId) ?? null,
      },
      ...(isChangelogExpanded
        ? { changelog: { startAt: 0, maxResults: issue.histories.length, total: issue.histories.length, histories: [...issue.histories].reverse() } }
        : {}),
    };
  }

  private getAttachmentJson(issue: FakeJiraIssue, attachment: FakeJiraAttachment): object {
    return {
      id: attachment.id,
      filename: attachment.filename,
      mimeType: attachment.mimeType,
      size: attachment.content.length,
      created: attachment.created ?? issue.created,
      author: attachment.author ?? issue.reporter,
    };
  }

  /** An upload, as Jira takes it: one multipart file, the XSRF opt-out required. */
  private handleUpload(issue: FakeJiraIssue, request: http.IncomingMessage, rawBody: Buffer, send: (status: number, body?: object) => void): void {
    if (request.headers['x-atlassian-token'] !== 'no-check') {
      send(403, { errorMessages: ['XSRF check failed'] });
      return;
    }
    const file = parseMultipartFile(rawBody, request.headers['content-type'] ?? '');
    if (!file) {
      send(400, { errorMessages: ['no file in the request'] });
      return;
    }
    if (file.content.length > this.attachmentUploadLimitBytes) {
      send(413, { errorMessages: ['The file is too large'] });
      return;
    }
    this.nextAttachmentId += 1;
    const attachment: FakeJiraAttachment = {
      id: this.nextAttachmentId.toString(),
      filename: file.filename,
      mimeType: file.mimeType,
      content: file.content,
      author: this.options.aiAccount,
      created: new Date().toISOString(),
    };
    issue.attachments.push(attachment);
    this.touch(issue);
    send(200, [this.getAttachmentJson(issue, attachment)]);
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse): Promise<void> {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const method = request.method ?? 'GET';
    this.requestLog.push(`${method} ${url.pathname}`);
    const send = (status: number, body?: object): void => {
      response.writeHead(status, body === undefined ? {} : { 'content-type': jsonContentType });
      response.end(body === undefined ? undefined : JSON.stringify(body));
    };
    if (request.headers.authorization !== this.getExpectedAuthorization()) {
      send(401, { errorMessages: ['Client must be authenticated to access this resource.'] });
      return;
    }
    const rawBody = await this.readRawBody(request);
    const isMultipart = (request.headers['content-type'] ?? '').startsWith('multipart/');
    const requestBody: FakeJiraRequestBody = !isMultipart && rawBody.length > 0 ? JSON.parse(rawBody.toString('utf8')) : {};
    const route = url.pathname.startsWith(restPrefix) ? url.pathname.slice(restPrefix.length) : url.pathname;
    const issueMatch = /^\/issue\/([^/]+)(\/(changelog|comment|assignee|remotelink|attachments)(?:\/([^/]+))?)?$/.exec(route);
    const statusesMatch = /^\/project\/([^/]+)\/statuses$/.exec(route);
    const attachmentContentMatch = /^\/attachment\/content\/([^/]+)$/.exec(route);

    if (method === 'GET' && route === '/myself') {
      send(200, { accountId: this.options.aiAccount.accountId });
    } else if (method === 'GET' && statusesMatch) {
      send(200, [{ statuses: this.options.statuses }]);
    } else if (method === 'GET' && route === '/group/bulk') {
      // Only the groups of exactly the names asked for, as `groupName=` filters.
      const names = url.searchParams.getAll('groupName');
      const values = [...this.groups.values()].filter((group) => names.includes(group.name)).map(({ name, groupId }) => ({ name, groupId }));
      send(200, { startAt: 0, maxResults: 50, total: values.length, isLast: true, values });
    } else if (method === 'GET' && route === '/group/member') {
      const group = [...this.groups.values()].find((candidate) => candidate.groupId === url.searchParams.get('groupId'));
      if (!group) {
        send(404, { errorMessages: ['The group does not exist.'] });
        return;
      }
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      const maxResults = Number(url.searchParams.get('maxResults') ?? 50);
      const values = group.members.slice(startAt, startAt + maxResults);
      send(200, { startAt, maxResults, total: group.members.length, isLast: startAt + values.length >= group.members.length, values });
    } else if (method === 'GET' && route === '/priority/search') {
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      const maxResults = Number(url.searchParams.get('maxResults') ?? 50);
      const values = fakeJiraPriorities.slice(startAt, startAt + maxResults);
      send(200, { startAt, maxResults, total: fakeJiraPriorities.length, isLast: startAt + values.length >= fakeJiraPriorities.length, values });
    } else if (method === 'GET' && route === '/attachment/meta') {
      send(200, { enabled: true, uploadLimit: this.attachmentUploadLimitBytes });
    } else if (method === 'GET' && attachmentContentMatch) {
      const attachment = [...this.issues.values()].flatMap((issue) => issue.attachments).find((candidate) => candidate.id === attachmentContentMatch[1]);
      if (!attachment) {
        send(404, { errorMessages: ['The attachment does not exist.'] });
        return;
      }
      if (url.searchParams.get('redirect') !== 'false') {
        // As Jira Cloud: the content is the media file's, on another host; the connector reads its id and never follows.
        response.writeHead(303, { location: `https://media.example.invalid/file/${getFakeMediaId(attachment.id)}/binary?token=fake&name=${encodeURIComponent(attachment.filename)}` });
        response.end();
        return;
      }
      // With `redirect=false`, as the download asks, Jira answers with the file itself.
      response.writeHead(200, { 'content-type': attachment.mimeType, 'content-length': attachment.content.length });
      response.end(attachment.content);
    } else if (method === 'POST' && route === '/search/jql') {
      const isChangelogExpanded = requestBody.expand === 'changelog';
      send(200, { issues: this.getSearchedIssues(requestBody.jql).map((issue) => this.getIssueJson(issue, isChangelogExpanded)), isLast: true });
    } else if (issueMatch) {
      const issue = this.issues.get(decodeURIComponent(issueMatch[1]));
      if (!issue) {
        send(404, { errorMessages: ['Issue does not exist or you do not have permission to see it.'] });
        return;
      }
      if (method === 'POST' && issueMatch[3] === 'attachments') this.handleUpload(issue, request, rawBody, send);
      else this.handleIssueRoute(method, issue, issueMatch[3], issueMatch[4], url, requestBody, send);
    } else {
      send(404, { errorMessages: [`fake Jira does not serve ${method} ${url.pathname}`] });
    }
  }

  private handleIssueRoute(
    method: string,
    issue: FakeJiraIssue,
    subresource: string | undefined,
    subresourceId: string | undefined,
    url: URL,
    requestBody: FakeJiraRequestBody,
    send: (status: number, body?: object) => void,
  ): void {
    if (method === 'GET' && subresource === undefined) {
      send(200, this.getIssueJson(issue, false));
    } else if (method === 'GET' && subresource === 'changelog') {
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      const maxResults = Number(url.searchParams.get('maxResults') ?? issue.histories.length);
      const values = issue.histories.slice(startAt, startAt + maxResults);
      send(200, { startAt, maxResults, total: issue.histories.length, isLast: startAt + values.length >= issue.histories.length, values });
    } else if (method === 'POST' && subresource === 'comment') {
      const parsedBody = commentBodySchema.safeParse(requestBody.body);
      if (!parsedBody.success || checkHasEmptyTextNode(parsedBody.data.content)) {
        send(400, { errorMessages: ['INVALID_INPUT'] });
        return;
      }
      const parentId = requestBody.parentId === undefined ? null : String(requestBody.parentId);
      const threadRefusal = parentId === null ? null : this.getThreadRefusal(issue, parentId);
      if (threadRefusal !== null) {
        send(400, { errorMessages: [], errors: { comment: threadRefusal } });
        return;
      }
      this.nextCommentId += 1;
      const comment: FakeJiraComment = {
        id: this.nextCommentId.toString(),
        author: this.options.aiAccount,
        created: new Date().toISOString(),
        body: parsedBody.data,
        ...(parentId === null ? {} : { parentId: Number(parentId) }),
      };
      issue.comments.push(comment);
      this.touch(issue);
      send(201, { id: comment.id, ...(comment.parentId === undefined ? {} : { parentId: comment.parentId }) });
    } else if (method === 'PUT' && subresource === 'comment' && subresourceId !== undefined) {
      const commentId = decodeURIComponent(subresourceId);
      this.editRequests.push({ issueKey: issue.key, commentId, notifyUsers: url.searchParams.get('notifyUsers') });
      const refusal = this.editRefusals.shift();
      if (refusal !== undefined) {
        send(refusal, { errorMessages: [refusal === 404 ? `Can not find a comment with id ${commentId}` : 'The comment cannot be edited.'] });
        return;
      }
      const comment = issue.comments.find((candidate) => candidate.id === commentId);
      if (!comment) {
        send(404, { errorMessages: [`Can not find a comment with id ${commentId}`] });
        return;
      }
      const parsedBody = commentBodySchema.safeParse(requestBody.body);
      if (!parsedBody.success || checkHasEmptyTextNode(parsedBody.data.content)) {
        send(400, { errorMessages: ['INVALID_INPUT'] });
        return;
      }
      comment.body = parsedBody.data;
      comment.updated = new Date().toISOString();
      comment.updateAuthor = this.options.aiAccount;
      this.touch(issue);
      send(200, comment);
    } else if (method === 'GET' && subresource === 'comment' && subresourceId !== undefined) {
      const comment = issue.comments.find((candidate) => candidate.id === decodeURIComponent(subresourceId));
      if (comment) send(200, comment);
      else send(404, { errorMessages: [`Can not find a comment with id ${subresourceId}`] });
    } else if (method === 'GET' && subresource === 'comment') {
      // `orderBy=-created` is newest first (the read-back); `created` (or none) is oldest first, paged like Jira's.
      const ordered = url.searchParams.get('orderBy') === '-created' ? [...issue.comments].reverse() : [...issue.comments];
      const startAt = Number(url.searchParams.get('startAt') ?? 0);
      const maxResults = Number(url.searchParams.get('maxResults') ?? ordered.length);
      send(200, { startAt, maxResults, total: ordered.length, comments: ordered.slice(startAt, startAt + maxResults) });
    } else if (method === 'GET' && subresource === 'remotelink') {
      send(200, []);
    } else if (method === 'PUT' && subresource === 'assignee') {
      if (this.refusedAssigneeIssueKeys.has(issue.key)) {
        send(400, { errorMessages: [], errors: { assignee: 'This user cannot be assigned issues in this project.' } });
        return;
      }
      const accountId = requestBody.accountId;
      if (typeof accountId !== 'string') {
        send(400, { errorMessages: ['accountId is required'] });
        return;
      }
      this.addHistory(issue, this.options.aiAccount, { field: 'assignee', fieldId: 'assignee', from: issue.assignee?.accountId ?? null, to: accountId });
      issue.assignee = { accountId };
      this.touch(issue);
      send(204);
    } else {
      send(404, { errorMessages: [`fake Jira does not serve ${method} on an issue's ${subresource ?? 'fields'}`] });
    }
  }

  private async readRawBody(request: http.IncomingMessage): Promise<Buffer> {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    return Buffer.concat(chunks);
  }
}

/** The one file of a multipart body: its name, its type and its bytes; `null` when there is none. */
function parseMultipartFile(body: Buffer, contentType: string): { filename: string; mimeType: string; content: Buffer } | null {
  const boundary = /boundary=([^;]+)/.exec(contentType)?.[1];
  if (!boundary) return null;
  const start = body.indexOf(`--${boundary}\r\n`);
  const headerEnd = body.indexOf('\r\n\r\n', start);
  const end = body.indexOf(`\r\n--${boundary}--`, headerEnd);
  if (start < 0 || headerEnd < 0 || end < 0) return null;
  const headers = body.subarray(start, headerEnd).toString('utf8');
  const filename = /filename="([^"]*)"/.exec(headers)?.[1];
  if (filename === undefined) return null;
  return { filename, mimeType: /Content-Type: ([^\r\n]+)/i.exec(headers)?.[1] ?? 'application/octet-stream', content: Buffer.from(body.subarray(headerEnd + 4, end)) };
}
