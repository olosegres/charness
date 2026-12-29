/**
 * @description Pure helpers behind the OpenCode `/connect` OAuth (subscription)
 * flow. The bot's `/connect` used to do API-key auth only (`PUT /auth/{id}` with
 * `{type:'api',key}`); this layer adds provider OAuth by driving
 * `opencode auth login -p <id> -m <label>` in a pty out-of-band — the same
 * pattern as the json-stream Claude `/login` flow (`utils/claudeAuthLogin.ts`).
 * These are the parse/decision helpers; the impure pty driving + per-thread
 * state live in `agentLogin/agentLogin.ts`.
 *
 * Two OAuth shapes are handled, auto-detected from the pty output:
 *  - DEVICE flow (openai "ChatGPT Pro/Plus (headless)", github-copilot, …): the
 *    CLI prints a sign-in URL + a short code to ENTER at that URL, then polls
 *    ("Waiting for authorization…") and exits 0 once the user authorises in a
 *    browser. Nothing is pasted back — the bot relays URL+code and waits for exit.
 *  - PASTE flow: the CLI prints a URL then waits for the user to paste an
 *    authorization code back — the bot arms a pending-code state (next plain text
 *    is written into the pty, then deleted as a secret).
 *
 * Success is authoritative from the on-disk `auth.json` (the provider's entry
 * flips to `type:"oauth"`), with the process exit code as the fallback.
 */

import * as os from 'os';
import * as path from 'path';
import { t } from '../i18n';

/** One auth method offered by a provider in the `/provider/auth` catalog. */
export interface OpenCodeAuthMethod {
  /** `oauth` | `api` | (future) — verbatim from the catalog. */
  type: string;
  /** Human label, passed verbatim to `opencode auth login -m <label>`. */
  label: string;
  /** Whether the method carries extra `prompts` (multi-step, e.g. an instance URL). */
  hasPrompts: boolean;
  /** OpenCode 2's id of the way: with it the sign-in runs over the account's server, not as `opencode auth login`. */
  id?: string;
}

/** How a sign-in attempt on a server stands. */
export type ProviderSignInState = { status: 'pending' } | { status: 'complete' } | { status: 'failed'; reason: string | null };

/** One sign-in attempt that a backend's own server runs (`AgentAdapter.startProviderSignIn`). */
export interface ProviderSignInAttempt {
  url: string;
  /** What the person enters on the page, of a device sign-in; `null` otherwise. */
  deviceCode: string | null;
  /** The page shows a code the person sends back; else the sign-in finishes by itself (a browser one through a local address). */
  isCodePasted: boolean;
  expiresAt: number;
  /** Rejects when its server gives no answer, which says nothing about the attempt; one the server does not know any more has failed. */
  readState(): Promise<ProviderSignInState>;
  submitCode(code: string): Promise<void>;
  cancel(): Promise<void>;
}

/** OpenCode's own label of the one-field API-key method (what `/provider/auth` lists, and what it offers any provider without a plugin). */
export const apiKeyMethodLabel = 'Manually enter API Key';

/**
 * @description Strip ANSI/OSC escape sequences and carriage returns so the
 * text-shape detectors below match against clean content. Deliberately minimal
 * (detection-only) — the topic-facing relay reuses the fuller `cleanOutput`.
 */
export function stripAnsiForDetection(raw: string): string {
  return raw
    // CSI sequences: ESC [ … final-byte
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    // OSC sequences: ESC ] … (BEL | ESC \)
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g, '')
    // stray single-char escapes
    .replace(/\u001b[@-Z\\-_]/g, '')
    .replace(/\r/g, '');
}

/**
 * @description Parse a provider's auth methods out of the `GET /provider/auth`
 * catalog (`{ providerId: [{type,label,prompts?}, …] }`). Returns `[]` for an
 * unknown provider or a malformed catalog. Order is preserved (the picker shows
 * methods in catalog order).
 */
export function parseProviderAuthMethods(raw: unknown, providerId: string): OpenCodeAuthMethod[] {
  if (!raw || typeof raw !== 'object') return [];
  const methods = (raw as Record<string, unknown>)[providerId];
  if (!Array.isArray(methods)) return [];
  const out: OpenCodeAuthMethod[] = [];
  for (const m of methods) {
    if (!m || typeof m !== 'object') continue;
    const { type, label, prompts } = m as { type?: unknown; label?: unknown; prompts?: unknown };
    if (typeof type !== 'string' || typeof label !== 'string') continue;
    out.push({ type, label, hasPrompts: Array.isArray(prompts) && prompts.length > 0 });
  }
  return out;
}

/** Whether a provider owns a custom auth flow in the `/provider/auth` catalog. */
export function checkProviderHasAuthCatalogEntry(raw: unknown, providerId: string): boolean {
  if (!raw || typeof raw !== 'object') return false;
  return Array.isArray((raw as Record<string, unknown>)[providerId]);
}

/**
 * OpenCode lists ordinary API-key providers in `/provider`, not `/provider/auth`.
 * Give those providers the same one-field key flow used by the native `/connect` UI.
 */
export function getGenericProviderAuthMethods(raw: unknown, providerId: string): OpenCodeAuthMethod[] {
  if (!raw || typeof raw !== 'object') return [];
  const providers = (raw as { all?: unknown }).all;
  if (!Array.isArray(providers)) return [];
  const isAvailable = providers.some((provider) => {
    if (!provider || typeof provider !== 'object') return false;
    return (provider as { id?: unknown }).id === providerId;
  });
  return isAvailable
    ? [{ type: 'api', label: apiKeyMethodLabel, hasPrompts: false }]
    : [];
}

/** An OAuth (subscription/account) method. */
export function checkIsOAuthMethod(method: OpenCodeAuthMethod): boolean {
  return method.type === 'oauth';
}

/** A single-field API-key method (no extra prompts) — the legacy `/connect` path. */
export function checkIsSimpleApiMethod(method: OpenCodeAuthMethod): boolean {
  return method.type === 'api' && !method.hasPrompts;
}

/** argv for `opencode auth login`, skipping the interactive provider+method pickers. */
export function buildOpenCodeAuthLoginArgs(providerId: string, methodLabel: string): string[] {
  return ['auth', 'login', '-p', providerId, '-m', methodLabel];
}

/** First `http(s)` URL in the (ANSI-stripped) pty output — the sign-in link. */
const oauthUrlRe = /https?:\/\/[^\s\u0000-\u001f]+/;
export function parseOpenCodeOAuthUrl(ptyOutput: string): string | null {
  const match = stripAnsiForDetection(ptyOutput).match(oauthUrlRe);
  return match ? match[0] : null;
}

/**
 * @description The short device code the user types AT the sign-in URL
 * ("Enter code: 95J2-4U74J"). Returns the code, or `null` for a non-device
 * (paste-style) flow that shows no such line.
 */
const deviceCodeRe = /Enter code:\s*([A-Za-z0-9][A-Za-z0-9-]{3,})/;
export function parseOpenCodeDeviceCode(ptyOutput: string): string | null {
  const match = stripAnsiForDetection(ptyOutput).match(deviceCodeRe);
  return match ? match[1] : null;
}

/** The device flow has printed everything and is polling for authorisation. */
export function checkIsAwaitingAuthorization(ptyOutput: string): boolean {
  return /Waiting for authorization/i.test(stripAnsiForDetection(ptyOutput));
}

/**
 * @description A paste-style flow is asking for the authorization code back
 * (the bot then treats the next plain text as that code). Kept a closed set of
 * phrasings so an unrelated line never false-arms the code-paste state.
 */
const pastePromptRe = /paste (?:the )?code|enter the (?:authorization|auth) code|authorization code:/i;
export function checkIsOpenCodeOAuthPastePrompt(ptyOutput: string): boolean {
  return pastePromptRe.test(stripAnsiForDetection(ptyOutput));
}

/**
 * @description Whether the accumulated pty output has reached the point where the
 * sign-in info is fully rendered and ready to relay: a URL is present AND the
 * flow has reached a stable stage (a device code, the "waiting" poll, or a paste
 * prompt). Gating on this avoids relaying a URL that is still rendering.
 */
export function checkIsOAuthInfoReady(ptyOutput: string): boolean {
  if (!parseOpenCodeOAuthUrl(ptyOutput)) return false;
  return (
    parseOpenCodeDeviceCode(ptyOutput) !== null ||
    checkIsAwaitingAuthorization(ptyOutput) ||
    checkIsOpenCodeOAuthPastePrompt(ptyOutput)
  );
}

/**
 * @description Resolve the OpenCode credentials file path, honouring
 * `XDG_DATA_HOME` (falls back to `~/.local/share`). This is where a completed
 * `opencode auth login` writes the provider's credential entry.
 */
export function getOpenCodeAuthFilePath(env: {
  XDG_DATA_HOME?: string;
  HOME?: string;
}): string {
  return path.join(getOpenCodeDataHome(env), 'opencode', 'auth.json');
}

export function getOpenCodeDataHome(env: { XDG_DATA_HOME?: string; HOME?: string }): string {
  return env.XDG_DATA_HOME?.trim() || path.join(env.HOME || '', '.local', 'share');
}

/** @description Where OpenCode's own sign-in store lives for the bot's shared server: the bot's `XDG_DATA_HOME`, else `~/.local/share`. */
export function getOpenCodeStoreDataHome(): string {
  return getOpenCodeDataHome({ XDG_DATA_HOME: process.env.XDG_DATA_HOME, HOME: os.homedir() });
}

/**
 * @description Whether the provider is authed in the parsed `auth.json` map. When
 * `wantType` is given (e.g. `'oauth'`), the entry's `type` must match — this is
 * what distinguishes a fresh OAuth success from a stale `api` entry left by an
 * earlier key-based `/connect`. Returns `null` when the map is unreadable so the
 * caller can fall back to the process exit code.
 */
export function checkProviderAuthed(
  authJson: unknown,
  providerId: string,
  wantType?: string,
): boolean | null {
  if (authJson === null || authJson === undefined) return null;
  if (typeof authJson !== 'object') return false;
  const entry = (authJson as Record<string, unknown>)[providerId];
  if (!entry || typeof entry !== 'object') return false;
  const type = (entry as { type?: unknown }).type;
  if (typeof type !== 'string') return false;
  return wantType ? type === wantType : true;
}

/**
 * @description Final success decision for the OAuth flow. `auth.json` is
 * authoritative (it reflects the real on-disk credential the CLI just wrote); the
 * process exit code is only the fallback when the file could not be read
 * (`authed === null`).
 */
export function checkIsOpenCodeOAuthSucceeded(input: {
  exitCode: number | null;
  authed: boolean | null;
}): boolean {
  if (input.authed !== null) return input.authed;
  return input.exitCode === 0;
}

/**
 * The methods the bot explains in its own words: OpenCode's ChatGPT plugin's three (its labels, verbatim from
 * `/provider/auth`), OpenCode 2's older browser way, and OpenCode's ordinary one-field API key, which any provider may offer.
 */
export type KnownOpenCodeAuthMethod = 'chatGptBrowser' | 'chatGptBrowserLegacy' | 'chatGptDevice' | 'apiKey';

const chatGptProviderId = 'openai';
const chatGptMethodLabels: Readonly<Record<string, KnownOpenCodeAuthMethod>> = {
  'ChatGPT Pro/Plus (browser)': 'chatGptBrowser',
  'ChatGPT Pro/Plus (headless)': 'chatGptDevice',
};

/** The same ways on OpenCode 2, by their id. */
const chatGptMethodIds: Readonly<Record<string, KnownOpenCodeAuthMethod>> = {
  'chatgpt-token-sharing': 'chatGptBrowser',
  'chatgpt-browser': 'chatGptBrowserLegacy',
  'chatgpt-headless': 'chatGptDevice',
};

/** The older browser way has none: its button keeps OpenCode's own label, so that it is not taken for the first browser way. */
const knownMethodButtonKeys: Readonly<Partial<Record<KnownOpenCodeAuthMethod, string>>> = {
  chatGptBrowser: 'connect.method_chatGptBrowser',
  chatGptDevice: 'connect.method_chatGptDevice',
  apiKey: 'connect.method_apiKey',
};
const knownMethodHintKeys: Readonly<Record<KnownOpenCodeAuthMethod, string>> = {
  chatGptBrowser: 'connect.methodHint_chatGptBrowser',
  chatGptBrowserLegacy: 'connect.methodHint_chatGptBrowserLegacy',
  chatGptDevice: 'connect.methodHint_chatGptDevice',
  apiKey: 'connect.methodHint_apiKey',
};

/** @description Which of the bot's own named methods `method` of `providerId` is; `null` for any other (shown with its catalog label). */
export function getKnownOpenCodeAuthMethod(providerId: string, method: OpenCodeAuthMethod): KnownOpenCodeAuthMethod | null {
  if (method.type === 'api' && !method.hasPrompts && method.label === apiKeyMethodLabel) return 'apiKey';
  if (providerId !== chatGptProviderId || method.type !== 'oauth') return null;
  return (method.id === undefined ? chatGptMethodLabels[method.label] : chatGptMethodIds[method.id]) ?? null;
}

/**
 * @description Short button label for a method in the sign-in method menu: the bot's own words for a known method
 * (🌐 ChatGPT in the browser · 📟 ChatGPT with a device code · 🔑 API key), else a lock for OAuth, a key for API with the
 * catalog label verbatim, capped so a long label never blows the inline-button width.
 */
export function buildConnectMethodButtonLabel(providerId: string, method: OpenCodeAuthMethod): string {
  const known = getKnownOpenCodeAuthMethod(providerId, method);
  const knownKey = known === null ? undefined : knownMethodButtonKeys[known];
  if (knownKey !== undefined) return t(knownKey);
  const emoji = checkIsOAuthMethod(method) ? '🔓' : '🔑';
  const label = method.label.length > 40 ? `${method.label.slice(0, 39)}…` : method.label;
  return `${emoji} ${label}`;
}

/** @description The menu's one-line explanation of a known method (what the operator will do); `null` for any other. */
export function getConnectMethodHint(providerId: string, method: OpenCodeAuthMethod): string | null {
  const known = getKnownOpenCodeAuthMethod(providerId, method);
  return known === null ? null : t(knownMethodHintKeys[known], { way: buildConnectMethodButtonLabel(providerId, method) });
}

const failureReasonMaxLength = 200;
const failureLineRe = /Failed to authorize(?::[ \t]*([^\n]*))?/g;

/**
 * @description Why `opencode auth login` failed, in its own words: the reason of its last `Failed to authorize: <reason>`
 * line (a busy callback port, the 5-minute callback timeout, a refused token exchange), trimmed and capped; `null` when
 * the output names none. The output never carries the pasted code (it goes to the callback server, not the terminal).
 */
export function parseOpenCodeAuthLoginFailure(ptyOutput: string): string | null {
  const matches = [...stripAnsiForDetection(ptyOutput).matchAll(failureLineRe)];
  const reason = matches.at(-1)?.[1]?.replace(/^Error:\s*/, '').trim() ?? '';
  if (reason === '') return null;
  return reason.length > failureReasonMaxLength ? `${reason.slice(0, failureReasonMaxLength - 1)}…` : reason;
}

// ── Loopback (browser) OAuth support ─────────────────────────────────────────
// Some providers offer a "browser" OAuth method that redirects to a loopback
// URL (`redirect_uri=http://localhost:<port>/auth/callback`) instead of showing
// a device code. Over Telegram the user's browser redirect hits THEIR OWN
// localhost, not the server's, so the flow never completes on its own. The bot
// bridges it: it relays the sign-in URL, the user pastes the resulting callback
// URL (or the bare code) back, and the bot replays it against the CLI's local
// callback server on the host to complete the exchange. These helpers parse the
// pieces; the fetch + pty state live in `agentLogin/agentLogin.ts`.

/** Details parsed out of the CLI's `Go to: <authorize-url>` sign-in URL. */
export interface OAuthAuthorizeDetails {
  /** The loopback callback port from `redirect_uri` (e.g. 1455), or `null`. */
  redirectPort: number | null;
  /** The loopback callback path from `redirect_uri` (e.g. `/auth/callback`), or `null`. */
  redirectPath: string | null;
  /** Whether `redirect_uri` targets loopback (localhost / 127.0.0.1 / [::1]). */
  isLoopback: boolean;
  /** The `state` param the CLI generated (needed to complete a bare-code reply). */
  state: string | null;
}

function checkIsLoopbackHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/**
 * @description Parse the authorize URL rendered by `opencode auth login` into its
 * loopback redirect target + `state`. Returns all-null/false when there is no
 * URL yet or it carries no loopback `redirect_uri`. Robust to junk: a malformed
 * URL yields the empty result rather than throwing.
 */
export function parseOAuthAuthorizeDetails(ptyOutput: string): OAuthAuthorizeDetails {
  const empty: OAuthAuthorizeDetails = {
    redirectPort: null,
    redirectPath: null,
    isLoopback: false,
    state: null,
  };
  const authorizeUrl = parseOpenCodeOAuthUrl(ptyOutput);
  if (!authorizeUrl) return empty;
  let parsed: URL;
  try {
    parsed = new URL(authorizeUrl);
  } catch {
    return empty;
  }
  const state = parsed.searchParams.get('state');
  const redirectUri = parsed.searchParams.get('redirect_uri');
  if (!redirectUri) return { ...empty, state };
  let redirect: URL;
  try {
    redirect = new URL(redirectUri);
  } catch {
    return { ...empty, state };
  }
  const isLoopback = checkIsLoopbackHost(redirect.hostname);
  const port = redirect.port ? Number(redirect.port) : null;
  return {
    redirectPort: Number.isFinite(port) ? port : null,
    redirectPath: redirect.pathname || null,
    isLoopback,
    state,
  };
}

/**
 * @description A loopback (browser) OAuth flow: the CLI redirects to a localhost
 * callback and shows NO device code (so it can't be relayed as a device flow).
 * This is the shape that can't self-complete over Telegram and needs the paste
 * bridge.
 */
export function checkIsLoopbackOAuthFlow(ptyOutput: string): boolean {
  if (parseOpenCodeDeviceCode(ptyOutput) !== null) return false;
  return parseOAuthAuthorizeDetails(ptyOutput).isLoopback;
}

/**
 * @description Is `text` a plausible OAuth authorization code? Deliberately
 * strict so a stale "awaiting reply" state can never swallow an unrelated chat
 * message (the "я перезагрузил" bug): a real code is a single token — no
 * whitespace, ASCII only, url-safe charset (optionally `#state`), bounded
 * length. A normal sentence (spaces / non-Latin) is rejected.
 */
const oauthCodeRe = /^[A-Za-z0-9._~+/=#-]{8,1024}$/;
export function checkIsPlausibleOAuthCode(text: string): boolean {
  return oauthCodeRe.test(text.trim());
}

/** Prefixes provider API keys start with (OpenAI / DeepSeek / Anthropic `sk-`, Google `AIza`, Groq, xAI, Perplexity, …). */
const providerKeyPrefixRe = /^(?:sk-|sk_|AIza|gsk_|xai-|pplx-|r8_|hf_|ghp_|gho_|github_pat_|nvapi-|fw_|csk-|tvly-)/;
/**
 * One unbroken token of key characters as long as a generated key (Mistral's 32, Cohere's 40): shorter tokens are names often enough
 * (`OpenRouter-Team-Account-2`).
 */
const keyTokenRe = /^[A-Za-z0-9_-]{32,}$/;

/**
 * @description Whether an answer where a NAME (or a provider id) was asked is shaped like an API key: one unbroken token that starts
 * like a provider's key, or a long generated-looking one (letters of both cases and digits). Such a text is a secret, deleted and never
 * used as a name — short keys (Google's 39, Mistral's 32 characters) fit a name's length.
 */
export function checkIsProviderKeyShaped(text: string): boolean {
  const token = text.trim();
  if (/\s/.test(token) || token.length < 16) return false;
  if (providerKeyPrefixRe.test(token)) return true;
  return keyTokenRe.test(token) && /[0-9]/.test(token) && /[a-z]/.test(token) && /[A-Z]/.test(token);
}

/**
 * @description Is `text` a plausible provider API key? A key is sent verbatim as
 * an HTTP `Authorization: Bearer <key>` header, and HTTP header values are
 * ISO-8859-1 with no whitespace/controls — so a value carrying spaces, tabs,
 * newlines, control chars or non-Latin-1 characters (e.g. Cyrillic) can NEVER be
 * a real key. Rejecting them up front turns a stray chat message ("я
 * перезагрузил") captured by a stale `/connect` state into a clear error at
 * paste time, instead of a cryptic `Header … has invalid value` on the next
 * request (live 2026-07-20). Deliberately permissive otherwise — it
 * only rules out the impossible, never guesses a provider's key shape.
 */
export function checkIsPlausibleProviderApiKey(text: string): boolean {
  const key = text.trim();
  if (key.length < 8 || key.length > 4096) return false;
  // No whitespace/controls anywhere, and every char within Latin-1 (0x21–0xFF).
  for (const ch of key) {
    const code = ch.codePointAt(0)!;
    if (code <= 0x20 || code === 0x7f || code > 0xff) return false;
  }
  return true;
}

/** A parsed OAuth callback URL the user pasted back (or one embedded in text). */
export interface OAuthCallbackParts {
  code: string | null;
  state: string | null;
  port: number | null;
  path: string | null;
}

/**
 * @description Extract callback parts from a pasted string IF it contains an
 * `http(s)` URL that looks like an OAuth callback — i.e. it carries a `code`
 * query param, or its path ends in `/callback`. Returns `null` when the text has
 * no such URL (so the caller can fall back to bare-code parsing). Never throws.
 */
export function parseOAuthCallbackFromReply(text: string): OAuthCallbackParts | null {
  const urlMatch = stripAnsiForDetection(text).match(oauthUrlRe);
  if (!urlMatch) return null;
  let parsed: URL;
  try {
    parsed = new URL(urlMatch[0]);
  } catch {
    return null;
  }
  const code = parsed.searchParams.get('code');
  const isCallbackPath = /\/callback\/?$/i.test(parsed.pathname);
  if (!code && !isCallbackPath) return null;
  const port = parsed.port ? Number(parsed.port) : null;
  return {
    code,
    state: parsed.searchParams.get('state'),
    port: Number.isFinite(port) ? port : null,
    path: parsed.pathname || null,
  };
}

/**
 * @name OpenCodeOAuthReply
 * @description The classified user reply to a pending OAuth flow. URL-FIRST (a
 * pasted callback URL wins), then a bare code, else `null` (not an OAuth reply —
 * the caller must NOT consume it as one). This ordering is the requested
 * behaviour: recognise a link first, otherwise recognise + validate a code.
 */
export type OpenCodeOAuthReply =
  | ({ kind: 'callback' } & OAuthCallbackParts)
  | { kind: 'code'; code: string }
  | null;

export function classifyOpenCodeOAuthReply(text: string): OpenCodeOAuthReply {
  const callback = parseOAuthCallbackFromReply(text);
  if (callback) return { kind: 'callback', ...callback };
  const trimmed = text.trim();
  if (checkIsPlausibleOAuthCode(trimmed)) return { kind: 'code', code: trimmed };
  return null;
}

/** What replaying a pasted OAuth reply to the CLI's local callback server comes to ({@link planLoopbackReplay}). */
export type LoopbackReplay = { kind: 'url'; url: string } | { kind: 'otherAddress' } | { kind: 'incomplete' };

/**
 * @description Where a pasted OAuth reply is replayed: `http://127.0.0.1:<port><path>?code&state`, always the port and path the
 * CLI itself printed in its authorize URL (`redirect`) — never ones from the paste, so a pasted link can never make the bot call
 * another local service. A pasted callback naming another port or path is `otherAddress` (a link from some other sign-in);
 * `incomplete` when the CLI's port, the code or the state is unknown (the state may come from the stored authorize URL when only a
 * bare code was pasted). The path defaults to `/auth/callback`.
 */
export function planLoopbackReplay(input: {
  redirect: { port: number | null; path: string | null; state: string | null };
  reply: Exclude<OpenCodeOAuthReply, null>;
}): LoopbackReplay {
  const { redirect, reply } = input;
  const path = redirect.path && redirect.path.startsWith('/') ? redirect.path : '/auth/callback';
  if (reply.kind === 'callback') {
    const isOtherPort = reply.port !== null && reply.port !== redirect.port;
    const isOtherPath = reply.path !== null && reply.path.replace(/\/$/, '') !== path.replace(/\/$/, '');
    if (isOtherPort || isOtherPath) return { kind: 'otherAddress' };
  }
  const state = (reply.kind === 'callback' ? reply.state : null) ?? redirect.state;
  if (redirect.port === null || !reply.code || !state) return { kind: 'incomplete' };
  const params = new URLSearchParams({ code: reply.code, state });
  return { kind: 'url', url: `http://127.0.0.1:${redirect.port}${path}?${params.toString()}` };
}
