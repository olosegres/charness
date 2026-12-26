/**
 * @description The form of an OpenCode error that may be shown to a person or written to the log, shared by both OpenCode
 * backends: the message of the known error shapes, its credentials redacted and its length capped.
 */

const genericOpenCodeErrorMessage = 'OpenCode request failed';

/** Placeholder written over every redacted credential. */
const openCodeErrorRedactedMarker = '[redacted]';
/**
 * Cap for a surfaced error string. A provider can attach a whole
 * request/response dump; the head carries the readable reason, the tail is
 * noise that would flood the topic.
 */
export const openCodeErrorMessageMaxLength = 500;

const openCodeErrorAuthSchemeRe = /\b(Bearer|Basic)\s+\S+/gi;
/**
 * Redaction is BEST-EFFORT and exists for the STRING path only — a provider's
 * prose message or an HTTP error-response body, which must be surfaced for the
 * user to act on. Being name-based it cannot promise to catch a credential a
 * provider ships under a field name (or in a shape) nobody has seen yet.
 *
 * That is precisely why an unrecognised STRUCTURED payload is deliberately NOT
 * rendered: it collapses to {@link genericOpenCodeErrorMessage} instead of
 * being serialised through these rules. Escaped nested JSON, header-pair
 * arrays (`[["x-api-key","…"]]`), unlisted field names and bare values all slip
 * past a name-based rule, and the rendered text goes straight into a Telegram
 * topic and the console log.
 *
 * The value branch stops at a JSON/prose separator instead of running to the
 * next whitespace: a greedy `\S+` swallowed the rest of the object, taking the
 * later fields with it — including the `429` / "rate limited" markers
 * {@link classifyAgentApiError} needs to arm the auto-retry.
 */
const openCodeErrorSecretAssignmentRe =
  /\b((?:api|auth|access|refresh|id|app|client|private|session|user|x)?[_ -]?(?:api[_ -]?key|key|token|secret|password|passwd|pwd|authorization|credential|cookie|signature)s?)\b("?\s*[:=]\s*)(?:(?:Bearer|Basic)\s+)?(?:"[^"]*"|'[^']*'|[^\s,{}\]"']+)/gi;
/**
 * Credential VALUE shapes, redacted whatever carries them: a provider echoes a
 * rejected key in prose with no field name at all ("401 invalid credential
 * sk-ant-…"), inside a header-pair array, or in a URL query string — none of
 * which the name-based rule above can see.
 */
const openCodeErrorCredentialValueRe = /\bsk-[A-Za-z0-9_-]+|\bghp_[A-Za-z0-9]+|\bAIza[A-Za-z0-9_-]+|\beyJ[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*/g;
/**
 * URL userinfo (`https://user:password@host`). The password half is not
 * required: a bare `https://<token>@host` is just as much a credential.
 *
 * Searched from the `://` on, with one look back for the scheme's last letter: a search that began with the whole scheme (`\w+:`) read
 * the rest of a long unbroken text again from each of its letters, 2.5 s for 40 KB, and the bot waits meanwhile.
 */
const openCodeErrorUrlUserInfoRe = /(?<=\w:\/\/)[^\s/@]+@/g;

/** @description Redact the credentials a string is known to carry (see the rules above): an error, a tool's command. */
export function redactOpenCodeCredentials(message: string): string {
  return message
    .replace(openCodeErrorSecretAssignmentRe, `$1$2${openCodeErrorRedactedMarker}`)
    .replace(openCodeErrorAuthSchemeRe, `$1 ${openCodeErrorRedactedMarker}`)
    .replace(openCodeErrorCredentialValueRe, openCodeErrorRedactedMarker)
    .replace(openCodeErrorUrlUserInfoRe, `${openCodeErrorRedactedMarker}@`);
}

/**
 * The start of the diagnostics block an auth plugin appends to every provider error it relays
 * (opencode-antigravity-auth: `\n\n[Debug Info]\nRequested Model: …\nProject: …\nEndpoint: …\nTool Debug Payload: …`): the
 * user's Google project id and part of the tool schema — nothing the person in the topic can act on, and it pushed the
 * provider's own reason out of the capped line. Cut before the text is surfaced; the bot log keeps it
 * ({@link getOpenCodeErrorLogText}).
 */
const openCodePluginDiagnosticsMarker = '\n\n[Debug Info]';
/**
 * OpenCode reports some failures a second time as the exception of its own code: `<Name>Error: <the same reason>` with the stack
 * under it. Neither helps the person in the topic, and without them both reports read the same. A stack is told by a line that names
 * a position (`:101:7`): a provider's own indented words that begin with "at" are kept.
 */
const openCodeExceptionNameRe = /^[A-Z]\w*Error: /;
const openCodeStackLineRe = /\n[ \t]+at \S[^\n]*[^\d\n]:\d+:\d+\)?[ \t\r]*(?=\n|$)/;
/** The lines of a stack that name no position: `at <anonymous>`, `at new Session`, `at native`, `at Array.map (native)`, `at async Promise.all (index 0)`. */
const openCodeStackLineWithoutPositionRe = /^\n[ \t]+at (?:(?:async )?<anonymous>|new [\w$.]+|native|[^\n]*\((?:<anonymous>|native|index \d+)\))[ \t\r]*$/;

/**
 * @description The text above an exception's stack; `null` when it carries none. The first line with a position is searched for, then
 * the stack's lines directly above it: one regex over all of them took seconds on a long foreign trace, and the bot waits meanwhile.
 */
function getTextAboveOpenCodeStack(text: string): string | null {
  const stackLine = openCodeStackLineRe.exec(text);
  if (stackLine === null) return null;
  let stackStart = stackLine.index;
  while (stackStart > 0) {
    const lineStart = text.lastIndexOf('\n', stackStart - 1);
    if (lineStart < 0 || !openCodeStackLineWithoutPositionRe.test(text.slice(lineStart, stackStart))) break;
    stackStart = lineStart;
  }
  return text.slice(0, stackStart);
}

/**
 * @description The surfaced form of an error string: the plugin diagnostics cut ({@link openCodePluginDiagnosticsMarker}), the name
 * and stack of an exception cut ({@link getTextAboveOpenCodeStack}), the credentials redacted, the length capped. Redaction runs BEFORE the cap: capping first could cut a secret
 * assignment in half and leave the head of the credential visible.
 */
function redactOpenCodeErrorMessage(message: string): string {
  const diagnosticsStart = message.indexOf(openCodePluginDiagnosticsMarker);
  const reason = diagnosticsStart >= 0 ? message.slice(0, diagnosticsStart) : message;
  const words = getTextAboveOpenCodeStack(reason)?.replace(openCodeExceptionNameRe, '') ?? reason;
  return redactOpenCodeCredentials(words).slice(0, openCodeErrorMessageMaxLength);
}

/** @description The message string of OpenCode's known error shapes (`{ data: { message } }`, `{ message }`, a string), else `null`. */
function readOpenCodeErrorString(error: unknown): string | null {
  if (typeof error === 'string') return error;
  if (!error || typeof error !== 'object') return null;
  const errorRecord = error as Record<string, unknown>;
  if (errorRecord.data && typeof errorRecord.data === 'object') {
    const errorData = errorRecord.data as Record<string, unknown>;
    if (typeof errorData.message === 'string') return errorData.message;
  }
  return typeof errorRecord.message === 'string' ? errorRecord.message : null;
}

/**
 * @description Extract the readable, SAFE-TO-SURFACE error form from OpenCode's
 * persisted and SSE payload shapes. Every return value of this function reaches
 * a Telegram topic and the console log, so a payload whose shape carries no
 * known message field yields the fixed {@link genericOpenCodeErrorMessage}: such
 * a payload is an arbitrary provider dump (a rejected request body, a header
 * list, a response echo) and `/connect` PUTs the user's provider key, so
 * rendering it is a credential-leak path that name-based redaction cannot close.
 * The retry classifier of OpenCode 1 reads the payload's own text instead.
 */
export function getOpenCodeErrorMessage(error: unknown): string {
  const errorString = readOpenCodeErrorString(error);
  return errorString === null ? genericOpenCodeErrorMessage : redactOpenCodeErrorMessage(errorString);
}

/**
 * @description The bot-log form of an error: the whole message string, plugin diagnostics included, credentials
 * redacted — what {@link getOpenCodeErrorMessage} cuts for the topic stays findable in the log.
 */
export function getOpenCodeErrorLogText(error: unknown): string {
  const errorString = readOpenCodeErrorString(error);
  return errorString === null ? genericOpenCodeErrorMessage : redactOpenCodeCredentials(errorString);
}

/** What OpenCode 1 was sent and refused, in its own words: `Expected string, got ["…"]`, then the place on a line of its own. The value is JSON, so it has no line break. */
const openCodeRefusedValueRe = /, got [^\n]*/;

/**
 * @description The body of an OpenCode 1 HTTP error, without the value a refused request held: that is the person's message or key, and
 * the error goes to the log. What was expected and where stays. Any other body comes back as it is.
 */
export function getOpenCodeRefusalWithoutSentValue(errorBody: string): string {
  let refusal: unknown;
  try {
    refusal = JSON.parse(errorBody);
  } catch {
    return errorBody;
  }
  if (!refusal || typeof refusal !== 'object' || !('data' in refusal)) return errorBody;
  const { data } = refusal;
  if (!data || typeof data !== 'object' || !('kind' in data) || !('message' in data) || typeof data.message !== 'string') return errorBody;
  return JSON.stringify({ ...refusal, data: { ...data, message: data.message.replace(openCodeRefusedValueRe, '') } });
}
