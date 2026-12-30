/**
 * Out-of-band sign-ins, relayed through the topic: `claude auth login` (json-stream `/login`) in a pty, and the `/connect` OAuth
 * of an OpenCode account, run by `opencode auth login` in a pty or, on OpenCode 2, by an attempt on the account's own server.
 * See README.md in this folder.
 */
import { promises as fsp } from 'fs';
import { getAdapter, getOpenCodeProfileAdapter } from '../adapters/createAdapter';
import { formatChatGptIdentity, getOpenCodeDefaultDataHome, getOpenCodeProfileEnv, readOpenCodeAccountIdentity, removeOpenCodeProfile, rereadOpenCodeProfile, type OpenCodeProfile } from '../utils/openCodeProfiles';
import type { SessionKey } from '../sessionKey';
import { resolveDataDir } from '../state';
import { sleep } from '../utils';
import { keyToString } from '../sessionKey';
import { getOpenCodeChildEnv } from '../installManager';
import { t } from '../i18n';
import { getClaudeProfileCommandName, getClaudeProfileLabel } from '../utils/claudeProfileLabels';
import { type IPty, spawn as spawnPty } from 'node-pty';
import { resolveClaudeBinary, resolveOpenCodeBinary } from '../utils/resolveBinary';
import {
  checkIsClaudeAuthLoginCodePrompt,
  parseClaudeAuthLoginUrl,
  checkIsAuthLoginSucceeded,
} from '../utils/claudeAuthLogin';
import {
  checkIsAnthropicSecretLike,
  claudeAuthStatusProbeTimeoutMs,
  extractAnthropicApiKey,
  getClaudeAuthCommandEnvironment,
  parseClaudeAuthStatus,
  readProcessErrorStdout,
  type ClaudeAuthStatus,
  type ClaudeProfileBilling,
  defaultClaudeProfileName,
} from '../utils/claudeProfiles';
import { getClaudeAuthStatusCommand } from '../utils/claudeAccountSettings';
import {
  getOpenCodeAuthFilePath,
  getOpenCodeStoreDataHome,
  checkProviderAuthed,
  buildOpenCodeAuthLoginArgs,
  checkIsOAuthInfoReady,
  parseOpenCodeOAuthUrl,
  parseOpenCodeDeviceCode,
  checkIsOpenCodeOAuthPastePrompt,
  checkIsLoopbackOAuthFlow,
  parseOAuthAuthorizeDetails,
  classifyOpenCodeOAuthReply,
  planLoopbackReplay,
  checkIsOpenCodeOAuthSucceeded,
  checkIsPlausibleOAuthCode,
  parseOpenCodeAuthLoginFailure,
  type ProviderSignInAttempt,
  type ProviderSignInState,
} from '../utils/openCodeAuthLogin';

/**
 * @description Every message that leaves a sign-in flow waiting for pasted input ends with the
 * localized `/esc to cancel` line — the way out of a pending login (Telegram renders the bare
 * `/esc` as a tappable command).
 */
function appendEscToCancelHint(text: string): string {
  return `${text}\n${t('login.esc_hint')}`;
}

// ═══════════════════════════════════════════════════════════════════════════════
//  json-stream `/login` — out-of-band OAuth via `claude auth login` in a pty
// ═══════════════════════════════════════════════════════════════════════════════
//
// The json-stream Claude backend has no TUI to host Claude's interactive `/login`,
// so the bot drives `claude auth login --claudeai` in a pty and relays it through
// the topic: sign-in URL out → pasted code in (the code message is deleted, with
// the 🔐 ack — same secret-handling as the tmux login-paste + /connect flows). An
// API account (`billing: 'api'`) runs `--console` instead — the Claude Console
// login that creates an API key in the profile's own directory — and its paste
// may be an existing API key instead of the code (handed to the bot, never typed
// into the pty). On
// success the pinned logged-out notice clears (the normal recovery path). Pure
// parse/decision helpers live in `utils/claudeAuthLogin.ts`; this is the impure
// pty driver + per-thread state (mirrors the apiErrorRetry pure-layer / manager
// split). The pty is a bot child, NOT restart-safe — a bot restart kills it and
// drops the in-flight login, which is correct (a half-done login has no state to
// preserve; the user just re-runs /login).

interface PendingAuthLogin {
  readonly pty: IPty;
  /** The account profile being signed in (`null` = the default `~/.claude` login). */
  readonly profile: ClaudeLoginProfile | null;
  /** Accumulated pty output (ANSI included) — re-parsed on each chunk. */
  output: string;
  /** The sign-in URL has been relayed to the topic. */
  urlRelayed: boolean;
  /** Fires if no sign-in URL appears in the window (OAuth-init call blocked). */
  readonly timeoutTimer: NodeJS.Timeout;
}

/**
 * How long to wait for the sign-in URL before giving up. The host egress firewall
 * can hold the OAuth-init network call (decision window up to ~2 min), so this is
 * generous; a permitted call returns the URL sub-second.
 */
const authLoginUrlTimeoutMs = 120_000;
const authLoginPtyCols = 100;
const authLoginPtyRows = 40;

// ── OpenCode `/connect` OAuth (subscription) — out of band ────────────────────
// Three shapes: a DEVICE flow (relay URL + code, wait for the user to authorise in a
// browser), a PASTE flow (relay URL, then the next plain text is the code) and a
// LOOPBACK one (the pasted localhost address is replayed on this machine). One flow,
// two drivers: `opencode auth login -p <id> -m <label>` in a pty (the shape is read off
// its output, success off `auth.json`), and on OpenCode 2 an attempt on the account's
// own server, which says the shape and how it ended. Pure parse/decision helpers live
// in `utils/openCodeAuthLogin.ts`.

/** What runs a sign-in under way. `attempt` is `null` until the server has started it; `missedReads`: its last reads with no answer. */
type OpenCodeSignInDriver = { kind: 'pty'; pty: IPty } | OpenCodeServerSignInDriver;
interface OpenCodeServerSignInDriver {
  kind: 'server';
  attempt: ProviderSignInAttempt | null;
  missedReads: number;
}

/** How often a server attempt is asked how it stands. */
const signInPollMs = 1_000;
/** So many reads in a row with no answer end the sign-in: fewer are a server too busy to answer, and the person may be about to finish. */
const signInMissedReadsMax = 5;
const signInReasonMaxLength = 200;

interface PendingOpenCodeOAuth {
  readonly driver: OpenCodeSignInDriver;
  /** The topic the flow talks to (a busy line names it). */
  readonly key: SessionKey;
  readonly providerId: string;
  readonly methodLabel: string;
  readonly profile?: OpenCodeProfile;
  /** What the topic calls the account being signed in (its name and its provider's). */
  readonly account: OpenCodeAccountTitle;
  /** Accumulated pty output (ANSI included) — re-parsed on each chunk. */
  output: string;
  /** The sign-in URL/code has been relayed to the topic. */
  infoRelayed: boolean;
  /**
   * Paste OR loopback flow: the next plain text is the OAuth reply — either a
   * pasted callback URL or a bare code. A device flow never sets this (it
   * self-completes when the user authorises at the URL — nothing is pasted).
   */
  awaitingReply: boolean;
  /**
   * The flow redirects to a loopback callback (`redirect_uri=localhost:<port>`)
   * that the user's remote browser can't reach — the bot must replay the pasted
   * callback on the host to complete it (see {@link submitOpenCodeOAuthReply}).
   */
  isLoopback: boolean;
  /** Loopback completion target parsed from the authorize URL. */
  redirectPort: number | null;
  redirectPath: string | null;
  /** `state` the CLI generated — needed to complete a bare-code loopback reply. */
  oauthState: string | null;
  /** Fires if no sign-in URL appears in the window (OAuth-init call blocked); a pty's only, a server call has its own deadline. */
  readonly timeoutTimer?: NodeJS.Timeout;
}

/**
 * @description Read the provider's credential type out of OpenCode's on-disk
 * `auth.json` after the flow exits. Returns `true` when the provider is authed
 * as `oauth` (a fresh success — distinct from a stale `api` entry left by an
 * earlier key-based `/connect`), `false` when it isn't, `null` when the file
 * can't be read (caller falls back to the exit code).
 */
async function readOpenCodeProviderAuthed(providerId: string, profile?: OpenCodeProfile): Promise<boolean | null> {
  try {
    const raw = await fsp.readFile(getOpenCodeAuthFilePath({ XDG_DATA_HOME: getOpenCodeLoginDataHome(profile) }), 'utf8');
    return checkProviderAuthed(JSON.parse(raw), providerId, 'oauth');
  } catch {
    return null;
  }
}

/** The `XDG_DATA_HOME` an OpenCode sign-in writes under: the named login's folder, else OpenCode's own store. */
function getOpenCodeLoginDataHome(profile?: OpenCodeProfile): string {
  return profile?.dataHome ?? getOpenCodeStoreDataHome();
}

/** What a sign-in calls an OpenCode account: its name (a named login's label, the store login's name) and its provider's name. */
export interface OpenCodeAccountTitle {
  name: string;
  providerName: string;
}

/** @description `«Second» (OpenAI)` — how every sign-in message names the account. */
export function formatOpenCodeAccountTitle(account: OpenCodeAccountTitle): string {
  return t('connect.accountTitle', { name: account.name, provider: account.providerName });
}

/**
 * A Claude account profile a `/login` signs in (`utils/claudeProfiles.ts`): its name for the confirmation and
 * the config directory the CLI must write the login into (`null` = the default `~/.claude`).
 */
export interface ClaudeLoginProfile {
  name: string;
  configDir: string | null;
  /**
   * `api`: an account billed to a Claude Console organization's API balance — the sign-in is `claude auth login
   * --console` (it creates an API key and keeps it in `configDir`), and a pasted API key is accepted in place of the
   * code. Absent: the subscription login (`--claudeai`).
   */
  billing?: ClaudeProfileBilling;
}

/**
 * @description The `claude auth login` arguments of a sign-in: `--console` for an API account, the subscription
 * otherwise. Never the keyless Console sign-in — that one lives outside `CLAUDE_CONFIG_DIR` (machine-wide) and signs
 * the claude.ai logins out; the subcommand never offers it.
 */
export function buildClaudeAuthLoginArgs(profile: ClaudeLoginProfile | null): string[] {
  return ['auth', 'login', profile?.billing === 'api' ? '--console' : '--claudeai'];
}

/** The link message of a profile's sign-in. A pasted API key is kept in an added account's own directory, so the main login's message offers none. */
function getProfileLinkTextKey(profile: ClaudeLoginProfile): 'account.login_url' | 'account.login_url_api' | 'account.login_url_apiMain' {
  if (profile.billing !== 'api') return 'account.login_url';
  return profile.configDir === null ? 'account.login_url_apiMain' : 'account.login_url_api';
}

/** An OpenCode account's API-key step that waited in a topic for its key: `profile` absent = OpenCode's own store. */
export interface EndedApiKeyStep {
  profile?: OpenCodeProfile;
}

/**
 * What the sign-in drivers need from the bot: the topic's send/delete, retiring the pinned logged-out
 * notice, a process runner for the `claude auth status` probe (run with the profile's `CLAUDE_CONFIG_DIR` when
 * one is signed in), and — optionally — a sink for the auth status a profile sign-in ends with, so the bot can
 * record the account's email and plan.
 */
export interface AgentLoginPorts {
  /** An OpenCode account was signed in and its server reads the sign-in (`account` absent = OpenCode's own store). */
  onOpenCodeAccountSignedIn?: (signedIn: { provider: string; account?: string }) => Promise<void>;
  replyToThread: (key: SessionKey, text: string) => Promise<number | null>;
  deleteThreadMessage: (key: SessionKey, messageId: number) => Promise<boolean>;
  clearAuthNotice: (key: SessionKey) => void;
  execFileAsync: (
    file: string,
    args: readonly string[],
    options: { timeout: number; env?: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string }>;
  onClaudeProfileAuthStatus?: (key: SessionKey, profile: ClaudeLoginProfile, status: ClaudeAuthStatus | null) => Promise<void>;
  /**
   * An API key pasted into an API account's sign-in (the pty is already stopped, the message deleted): the bot
   * verifies and stores it for that profile only, and returns the line to post. Absent: a pasted key is refused.
   */
  onClaudeProfileApiKey?: (key: SessionKey, profile: ClaudeLoginProfile, apiKey: string) => Promise<string>;
  /**
   * Whether the `/limits_autoswitch` list names Claude accounts but not this one: a successful sign-in then tells the operator to
   * add it there (`fallbackChain.ts` `checkIsClaudeProfileMissingFromChain`). Absent: no note.
   */
  checkIsProfileMissingFromLimitsList?: (profileName: string) => boolean;
  /**
   * Whether the main login (`~/.claude`) is billed to API credits: `/login` in a topic then signs it in as the API account it is, as its
   * 🔑 in `/accounts` does. Absent: a subscription.
   */
  checkIsMainAccountApiBilled?: () => boolean;
  /**
   * What the sign-in messages call the OpenCode account of `providerId` (`profile` absent = OpenCode's own store). Absent, or
   * failing: the login's own label / the provider id.
   */
  getOpenCodeAccountTitle?: (providerId: string, profile: OpenCodeProfile | undefined) => Promise<OpenCodeAccountTitle>;
  /** The other topic's name as the busy line shows it (`«Name»`); `null` when the bot knows none. */
  getTopicLabel?: (key: SessionKey) => string | null;
  /**
   * A named login's sign-in ended WITHOUT a sign-in — cancelled, refused by the busy rule, or failed — so whatever held the login
   * for that sign-in is over (a login a ➕ Add just created is then removed: `utils/openCodeNewLogins.ts`).
   */
  onOpenCodeSignInEnded?: (profile: OpenCodeProfile) => void;
  /**
   * Forget the topic's awaited API key of an OpenCode account (its state is the `/connect` step's, not the drivers'); `null` when none was
   * awaited. Called for every sign-in that starts ({@link createAgentLogin} `endPendingSignIns`).
   */
  dropApiKeyStep?: (key: SessionKey) => EndedApiKeyStep | null;
  /**
   * End every question for a typed text in the topic that is not a sign-in (a name, an address) and tell the topic; called for every
   * sign-in that starts (`connectors/telegram/commands/typedTextWaits.ts`).
   */
  endOtherTextWaits?: (key: SessionKey) => void;
  /** Whether the named login is one a ➕ Add just created that has never signed in: its failure line says it is not kept. */
  checkIsNewOpenCodeLogin?: (profileId: string) => boolean;
  /** The OpenCode twin of {@link AgentLoginPorts.checkIsProfileMissingFromLimitsList}: `accountId` absent = the store login. */
  checkIsOpenCodeAccountMissingFromLimitsList?: (providerId: string, accountId: string | undefined) => boolean;
}

/**
 * @description `text` (a sign-in confirmation), with — when the account is missing from the `/limits_autoswitch` list — one more
 * line in prose (never a button) saying to add it there so topics and agents use it. The one place that line is made: the
 * subscription and Console sign-ins, an OpenCode account's sign-in here, and the pasted API keys (`claudeAccounts.ts`,
 * `modelProviders.ts`) all end in it. `accountName` is what the screens call the account.
 */
export function appendLimitsListNote(text: string, accountName: string, isMissingFromLimitsList: boolean): string {
  return isMissingFromLimitsList ? `${text}\n${t('account.limitsListHint', { name: accountName })}` : text;
}

/**
 * @description Build the sign-in drivers over their ports. The in-flight flows (one per
 * thread, per sign-in kind) are state of the returned instance, not of the module.
 */
export function createAgentLogin(ports: AgentLoginPorts) {
  const { replyToThread, deleteThreadMessage, clearAuthNotice, execFileAsync, onClaudeProfileAuthStatus, onClaudeProfileApiKey, checkIsProfileMissingFromLimitsList } = ports;
  const getTopicLabel = ports.getTopicLabel ?? ((): string | null => null);

  /** A named login's sign-in is over without a sign-in (see {@link AgentLoginPorts.onOpenCodeSignInEnded}); the store login has nothing to free. */
  function endOpenCodeSignInWithoutLogin(profile: OpenCodeProfile | undefined): void {
    if (profile !== undefined) ports.onOpenCodeSignInEnded?.(profile);
  }

  /**
   * The failure line of an OpenCode sign-in that is over, then the end itself: a login a ➕ Add just created is not kept, so its line says
   * to add it again instead of signing in again.
   */
  async function reportOpenCodeSignInFailure(key: SessionKey, account: OpenCodeAccountTitle, profile: OpenCodeProfile | undefined, reason: string): Promise<void> {
    const isNewLogin = profile !== undefined && ports.checkIsNewOpenCodeLogin?.(profile.id) === true;
    await replyToThread(key, t(isNewLogin ? 'connect.oauth_failedNewAccount' : 'connect.oauth_failed', { account: formatOpenCodeAccountTitle(account), reason }));
    endOpenCodeSignInWithoutLogin(profile);
  }

  /** Per-thread in-flight `claude auth login` flows, keyed by `keyToString(key)`. */
  const pendingAuthLogins = new Map<string, PendingAuthLogin>();

  /**
   * @description Whether the thread's `/login` flow has reached the "paste code"
   * stage — the sign-in URL was relayed and the next plain text is the OAuth code.
   * Mirrors the tmux backend's `isLoginPastePending` (true only once the paste
   * prompt is live), so a message typed in the pre-URL boot window is NOT
   * swallowed/deleted as a code. Teardown still keys off the map itself, not this.
   */
  function checkIsAuthLoginAwaitingCode(key: SessionKey): boolean {
    return pendingAuthLogins.get(keyToString(key))?.urlRelayed === true;
  }

  /** Kill + forget a thread's in-flight login (idempotent). Reports nothing. */
  function cancelClaudeAuthLogin(key: SessionKey): void {
    const k = keyToString(key);
    const pending = pendingAuthLogins.get(k);
    if (!pending) return;
    pendingAuthLogins.delete(k);
    clearTimeout(pending.timeoutTimer);
    try {
      pending.pty.kill();
    } catch {
      /* already exited */
    }
  }

  /**
   * @description The one rule of sign-ins in a topic: a sign-in that starts ends whatever sign-in still waits there — Claude's, OpenCode's,
   * an awaited API key — so the next pasted text can only reach the new one. Every start goes through here (the two drivers below and
   * the API-key step of `modelProviders.ts`), right before it takes its place, with no await in between; a refused sign-in has not
   * started and ends nothing.
   *
   * Everything waiting is ended before this returns. The returned step tells the topic and reports the end of a named login's sign-in:
   * call it once the new sign-in is registered, or a login a ➕ Add just created would be removed while its other method starts.
   * `starting` is the named login the new sign-in is for.
   */
  function endPendingSignIns(key: SessionKey, starting?: OpenCodeProfile): () => Promise<void> {
    ports.endOtherTextWaits?.(key);
    return dropPendingSignIns(key, 'login.replaced', starting);
  }

  /**
   * @description Another question for a typed text takes the place of the sign-in that waits in the topic: it ends as for a newer sign-in
   * ({@link endPendingSignIns}), at once, and the topic is told in words of its own.
   */
  function endSignInsForQuestion(key: SessionKey): Promise<void> {
    const reportEnded = dropPendingSignIns(key, 'login.endedByQuestion');
    return reportEnded();
  }

  function dropPendingSignIns(key: SessionKey, lineKey: 'login.replaced' | 'login.endedByQuestion', starting?: OpenCodeProfile): () => Promise<void> {
    const k = keyToString(key);
    const openCodeSignIn = pendingOpenCodeOAuth.get(k);
    const hasPtySignIn = pendingAuthLogins.has(k) || openCodeSignIn !== undefined;
    cancelClaudeAuthLogin(key);
    cancelOpenCodeOAuthLogin(key);
    const apiKeyStep = ports.dropApiKeyStep?.(key) ?? null;
    if (!hasPtySignIn && apiKeyStep === null) return async () => {};

    const endedProfiles = [openCodeSignIn?.profile, apiKeyStep?.profile].filter((profile) => profile !== undefined);
    const isNewLoginDropped = endedProfiles.some((profile) => profile.id !== starting?.id && ports.checkIsNewOpenCodeLogin?.(profile.id) === true);
    return async () => {
      for (const profile of endedProfiles) endOpenCodeSignInWithoutLogin(profile);
      await replyToThread(key, isNewLoginDropped ? `${t(lineKey)}\n${t('connect.newAccountNotKept')}` : t(lineKey));
    };
  }

  /** Read `claude auth status --json` under `configDir`, or `null` if the probe fails or prints something else. */
  async function readAuthLoginStatus(configDir: string | null): Promise<ClaudeAuthStatus | null> {
    try {
      const { args, environment } = getClaudeAuthStatusCommand(configDir);
      const { stdout } = await execFileAsync(resolveClaudeBinary(), args, { timeout: claudeAuthStatusProbeTimeoutMs, env: environment });
      return parseClaudeAuthStatus(stdout);
    } catch (e) {
      // A logged-out directory makes the CLI exit non-zero WITH its JSON on stdout (probed on 2.1.296):
      // that is the answer, not a failed probe.
      return parseClaudeAuthStatus(readProcessErrorStdout(e));
    }
  }

  /**
   * @description Start the out-of-band `/login` flow for a json-stream thread: spawn
   * `claude auth login --claudeai` in a pty, relay the sign-in URL when it appears,
   * and arm the pending-code state (the thread's next plain text is written into the
   * pty as the code). Whatever sign-in waits in the thread ends first
   * ({@link endPendingSignIns}), an earlier `/login` too. With a
   * `profile` the CLI signs THAT account profile in (`CLAUDE_CONFIG_DIR` set on the
   * pty), the link message tells the operator to open it as the other account, and
   * the confirmation names the account; the default login is unchanged. An API
   * account's sign-in is `--console` ({@link buildClaudeAuthLoginArgs}) and its link
   * message offers pasting an existing API key instead.
   */
  async function startClaudeAuthLogin(key: SessionKey, requestedProfile: ClaudeLoginProfile | null = null): Promise<void> {
    const profile: ClaudeLoginProfile | null = requestedProfile === null && ports.checkIsMainAccountApiBilled?.() === true
      ? { name: defaultClaudeProfileName, configDir: null, billing: 'api' }
      : requestedProfile;
    const k = keyToString(key);
    const reportEndedSignIns = endPendingSignIns(key);

    let child: IPty;
    try {
      // A subscription login unless the profile is an API account (`--console`, metered by
      // design): `--claudeai` picks the Claude subscription, and dropping ANTHROPIC_API_KEY
      // keeps a stray key out of either login. cwd is irrelevant — login writes to the
      // config directory (`~/.claude`, or the profile's own).
      child = spawnPty(resolveClaudeBinary(), buildClaudeAuthLoginArgs(profile), {
        name: 'xterm-256color',
        cols: authLoginPtyCols,
        rows: authLoginPtyRows,
        cwd: process.cwd(),
        env: getClaudeAuthCommandEnvironment(profile?.configDir ?? null),
      });
    } catch (e) {
      console.warn(`[login] ${k} pty spawn failed:`, e);
      await reportEndedSignIns();
      await replyToThread(key, t('agent.login_failed'));
      return;
    }

    const pending: PendingAuthLogin = {
      pty: child,
      profile,
      output: '',
      urlRelayed: false,
      timeoutTimer: setTimeout(() => {
        void onAuthLoginUrlTimeout(key, child);
      }, authLoginUrlTimeoutMs),
    };
    pendingAuthLogins.set(k, pending);

    child.onData((chunk) => {
      const current = pendingAuthLogins.get(k);
      if (!current || current.pty !== child) return; // cancelled/replaced
      current.output += chunk;
      // Relay the URL only once the "paste code" prompt is up — that guarantees the
      // full URL block already rendered (never a chunk-split half-URL).
      if (!current.urlRelayed && checkIsClaudeAuthLoginCodePrompt(current.output)) {
        const url = parseClaudeAuthLoginUrl(current.output);
        if (url) {
          current.urlRelayed = true;
          clearTimeout(current.timeoutTimer);
          const linkText = current.profile
            ? t(getProfileLinkTextKey(current.profile), { name: getClaudeProfileLabel(current.profile.name), url })
            : t('agent.login_url', { url });
          void replyToThread(key, appendEscToCancelHint(linkText));
        }
      }
    });

    child.onExit(({ exitCode }) => {
      void onAuthLoginExit(key, child, exitCode);
    });
    await reportEndedSignIns();
  }

  /**
   * @description The pending flow's next plain text is the OAuth code: type it into
   * the pty, delete the user's message (the code is a single-use secret), and post
   * the 🔐 ack. The final success/failure notice comes from {@link onAuthLoginExit}.
   * A message that is not a plausible code (an ordinary sentence) is NOT consumed:
   * the flow stays armed and the topic is told it is still waiting, with `/esc` as
   * the way out — a pending login must never silently swallow the topic. Anything
   * that carries an Anthropic credential (`sk-ant-…`, also inside other text) is a
   * secret: deleted at once and never typed into the pty — see {@link submitClaudeApiKey}.
   * @returns `true` when the message was consumed (as the code, or as a key),
   *   `false` when it was answered with the waiting hint instead.
   */
  async function submitClaudeAuthLoginCode(
    key: SessionKey,
    code: string,
    messageId: number,
  ): Promise<boolean> {
    const pending = pendingAuthLogins.get(keyToString(key));
    if (!pending) return false;
    if (checkIsAnthropicSecretLike(code)) return submitClaudeApiKey(key, pending, code, messageId);
    if (!checkIsPlausibleOAuthCode(code)) {
      await replyToThread(key, appendEscToCancelHint(t('login.waiting_code')));
      return false;
    }
    pending.pty.write(`${code.trim()}\r`);
    await deleteThreadMessage(key, messageId);
    await replyToThread(key, t('agent.login_code_relayed', { agent: 'Claude' }));
    return true;
  }

  /**
   * @description A pasted text carrying `sk-ant-…` in a pending Claude sign-in. It is a secret whatever it is: the
   * message is deleted first. An API account takes the one usable API key it carries (bare, or inside
   * `ANTHROPIC_API_KEY=…` and the like) in place of the code: the console login is stopped and the
   * key goes to the bot ({@link AgentLoginPorts.onClaudeProfileApiKey}), which verifies and stores it for that profile
   * only. A subscription sign-in, or a credential that is not an API key (an admin key, an OAuth token), is refused
   * and the flow stays armed.
   */
  async function submitClaudeApiKey(key: SessionKey, pending: PendingAuthLogin, text: string, messageId: number): Promise<boolean> {
    await deleteThreadMessage(key, messageId);
    const profile = pending.profile;
    if (!profile || profile.billing !== 'api' || !onClaudeProfileApiKey) {
      await replyToThread(key, appendEscToCancelHint(t('account.apiKeyNotApiAccount')));
      return true;
    }
    const apiKey = extractAnthropicApiKey(text);
    if (apiKey === null) {
      await replyToThread(key, appendEscToCancelHint(t('account.apiKeyInvalidShape')));
      return true;
    }
    cancelClaudeAuthLogin(key); // the key replaces the console login: its pty must not report a failure later
    await replyToThread(key, t('agent.login_code_relayed', { agent: 'Claude' }));
    await replyToThread(key, await onClaudeProfileApiKey(key, profile, apiKey));
    return true;
  }

  /** No sign-in URL within the window → the OAuth-init call was likely blocked. */
  async function onAuthLoginUrlTimeout(key: SessionKey, child: IPty): Promise<void> {
    const k = keyToString(key);
    const pending = pendingAuthLogins.get(k);
    if (!pending || pending.pty !== child || pending.urlRelayed) return;
    cancelClaudeAuthLogin(key);
    await replyToThread(key, t('agent.login_failed'));
  }

  /**
   * @description The `claude auth login` process exited. If the thread's flow is
   * still active (not cancelled/replaced), report the outcome: `claude auth status`
   * is authoritative, exit code is the fallback. On success clear the pinned
   * logged-out notice (recovery). A cancelled flow already dropped its entry, so
   * this no-ops for it (never reports a false "success" on a teardown kill).
   */
  async function onAuthLoginExit(
    key: SessionKey,
    child: IPty,
    exitCode: number,
  ): Promise<void> {
    const k = keyToString(key);
    const pending = pendingAuthLogins.get(k);
    if (!pending || pending.pty !== child) return; // cancelled/replaced → no report
    clearTimeout(pending.timeoutTimer);
    pendingAuthLogins.delete(k);
    const status = await readAuthLoginStatus(pending.profile?.configDir ?? null);
    const isSucceeded = checkIsAuthLoginSucceeded({ exitCode, loggedIn: status?.loggedIn ?? null });
    if (pending.profile) {
      // The bot records the account (email, plan) whatever the outcome — a failed sign-in reads as logged out.
      await onClaudeProfileAuthStatus?.(key, pending.profile, status);
      // The `default` profile IS the `~/.claude` login: a success retires the pinned logged-out notice, as `/login` does.
      if (isSucceeded && pending.profile.configDir === null) clearAuthNotice(key);
      await replyToThread(key, isSucceeded ? formatProfileLoginSuccess(pending.profile, status) : t('account.login_failed', { name: getClaudeProfileLabel(pending.profile.name), login: getClaudeProfileCommandName(pending.profile.name) }));
      return;
    }
    if (isSucceeded) {
      clearAuthNotice(key); // recovery → retire any pinned logged-out notice
      await replyToThread(key, t('agent.login_success'));
    } else {
      await replyToThread(key, t('agent.login_failed'));
    }
  }

  /**
   * The confirmation of a profile sign-in: the email and plan, or — billed to the API — the email and Console organization, and
   * the note to add the account to the `/limits_autoswitch` list when the list names Claude accounts but not this one.
   */
  function formatProfileLoginSuccess(profile: ClaudeLoginProfile, status: ClaudeAuthStatus | null): string {
    const confirmation = status?.billing === 'api'
      ? t('account.login_success_api', { name: getClaudeProfileLabel(profile.name), email: status.email ?? '?', org: status.orgName ?? '?' })
      : t('account.login_success', { name: getClaudeProfileLabel(profile.name), email: status?.email ?? '?', plan: status?.subscriptionType ?? '?' });
    return appendLimitsListNote(confirmation, getClaudeProfileLabel(profile.name), checkIsProfileMissingFromLimitsList?.(profile.name) === true);
  }

  /** Per-thread in-flight `opencode auth login` OAuth flows, keyed by `keyToString(key)`. */
  const pendingOpenCodeOAuth = new Map<string, PendingOpenCodeOAuth>();

  /**
   * @description Whether the thread's OAuth flow has reached a stage where the next
   * plain text is the OAuth reply (a paste-style code OR a loopback callback URL).
   * A device flow never sets this (nothing is pasted back — it self-completes).
   */
  function checkIsOpenCodeOAuthAwaitingReply(key: SessionKey): boolean {
    return pendingOpenCodeOAuth.get(keyToString(key))?.awaitingReply === true;
  }

  /** Kill + forget a thread's in-flight OAuth login (idempotent). Reports nothing. */
  function cancelOpenCodeOAuthLogin(key: SessionKey): void {
    const k = keyToString(key);
    const pending = pendingOpenCodeOAuth.get(k);
    if (!pending) return;
    pendingOpenCodeOAuth.delete(k);
    clearTimeout(pending.timeoutTimer);
    if (pending.driver.kind === 'server') {
      cancelServerAttempt(pending.driver.attempt);
      return;
    }
    try {
      pending.driver.pty.kill();
    } catch {
      /* already exited */
    }
  }

  /** An attempt the server no longer has (done, expired, a restarted server) has nothing to cancel. */
  function cancelServerAttempt(attempt: ProviderSignInAttempt | null): void {
    void attempt?.cancel().catch((e: unknown) => console.warn('[connect] the sign-in attempt was not cancelled:', e instanceof Error ? e.message : e));
  }

  /** What the sign-in messages call the account; the login's own label / the provider id when the bot cannot tell. */
  async function readOpenCodeAccountTitle(providerId: string, profile: OpenCodeProfile | undefined): Promise<OpenCodeAccountTitle> {
    const fallback = { name: profile?.label ?? providerId, providerName: providerId };
    try {
      return (await ports.getOpenCodeAccountTitle?.(providerId, profile)) ?? fallback;
    } catch (e) {
      console.warn(`[connect] the name of the OpenCode account ${profile?.id ?? 'default'}/${providerId} cannot be read:`, e instanceof Error ? e.message : e);
      return fallback;
    }
  }

  /**
   * @description The line refusing a sign-in that another topic's flow holds: one of the same account (both would write
   * one sign-in file), or a browser sign-in of the same provider and method waiting for its callback (OpenCode's callback
   * port is fixed: only one such flow can listen on the machine). `null` when nothing stands in the way. A browser flow
   * that has not relayed its link yet is not caught here: the second CLI's `listen` fails and that reason is reported.
   */
  function getBusySignInLine(k: string, providerId: string, methodLabel: string, profile: OpenCodeProfile | undefined, account: OpenCodeAccountTitle): string | null {
    for (const [otherKey, other] of pendingOpenCodeOAuth) {
      if (otherKey === k) continue;
      // Where the flow that holds it runs: the topic by its name, or «in another topic» when the bot has none for it (never a raw id).
      const topic = getTopicLabel(other.key);
      const where = topic === null ? t('connect.busyElsewhere') : t('connect.busyInTopic', { topic });
      if (other.providerId === providerId && other.profile?.id === profile?.id) {
        return t('connect.oauth_sameAccountBusy', { account: formatOpenCodeAccountTitle(account), where });
      }
      if (other.providerId === providerId && other.methodLabel === methodLabel && other.isLoopback && other.awaitingReply) {
        return t('connect.oauth_browserBusy', { provider: account.providerName, where });
      }
    }
    return null;
  }

  /**
   * @description Start the out-of-band OAuth flow of an OpenCode account (`profile` absent = OpenCode's own store): spawn
   * `opencode auth login -p <id> -m <label>` in a pty (under the named login's folder), or, for a way of OpenCode 2
   * (`methodId`), an attempt on the account's own server; relay the sign-in URL (+ the device code, for a device flow) and
   * — for a paste or browser flow — arm the pending-reply state. Whatever sign-in waits in this topic ends first
   * ({@link endPendingSignIns}); another topic's flow that holds the account or the browser callback refuses it
   * ({@link getBusySignInLine}), and then this topic's own goes on waiting.
   */
  async function startOpenCodeOAuthLogin(
    key: SessionKey,
    providerId: string,
    methodLabel: string,
    profile?: OpenCodeProfile,
    methodId?: string,
  ): Promise<void> {
    const k = keyToString(key);
    if (profile !== undefined && rereadOpenCodeProfile(profile) === undefined) {
      // An older menu of a login removed since: no sign-in is written into its folder.
      await replyToThread(key, t('connect.accountGone', { name: profile.label }));
      return;
    }
    const account = await readOpenCodeAccountTitle(providerId, profile);
    const accountTitle = formatOpenCodeAccountTitle(account);
    // From here to the flow's entry nothing awaits: the busy check and the claim are one step.
    const busyLine = getBusySignInLine(k, providerId, methodLabel, profile, account);
    if (busyLine !== null) {
      await replyToThread(key, busyLine);
      endOpenCodeSignInWithoutLogin(profile);
      return;
    }
    const reportEndedSignIns = endPendingSignIns(key, profile);
    const waiting = { key, providerId, methodLabel, profile, account, output: '', infoRelayed: false, awaitingReply: false, isLoopback: false, redirectPort: null, redirectPath: null, oauthState: null };

    if (methodId !== undefined) {
      const driver: OpenCodeServerSignInDriver = { kind: 'server', attempt: null, missedReads: 0 };
      const pending: PendingOpenCodeOAuth = { ...waiting, driver };
      pendingOpenCodeOAuth.set(k, pending);
      await reportEndedSignIns();
      void runServerSignIn(key, pending, driver, methodId);
      return;
    }

    let child: IPty;
    try {
      // Drop provider API-key envs so the login uses the subscription/account path
      // and can't be short-circuited by an ambient key. cwd is irrelevant — login
      // writes to OpenCode's global auth.json.
      const env = profile ? getOpenCodeProfileEnv(getOpenCodeChildEnv(), profile) : getOpenCodeChildEnv();
      delete env.OPENAI_API_KEY;
      delete env.ANTHROPIC_API_KEY;
      child = spawnPty(resolveOpenCodeBinary(), buildOpenCodeAuthLoginArgs(providerId, methodLabel), {
        name: 'xterm-256color',
        cols: authLoginPtyCols,
        rows: authLoginPtyRows,
        cwd: process.cwd(),
        env,
      });
    } catch (e) {
      console.warn(`[connect] ${k} opencode oauth pty spawn failed:`, e);
      // The failure first: the other report may remove a just added login, whose failure line must still say it is not kept.
      await reportOpenCodeSignInFailure(key, account, profile, t('connect.oauth_failed_unknownReason'));
      await reportEndedSignIns();
      return;
    }

    const pending: PendingOpenCodeOAuth = {
      ...waiting,
      driver: { kind: 'pty', pty: child },
      timeoutTimer: setTimeout(() => {
        void onOpenCodeOAuthUrlTimeout(key, child);
      }, authLoginUrlTimeoutMs),
    };
    pendingOpenCodeOAuth.set(k, pending);

    child.onData((chunk) => {
      const current = pendingOpenCodeOAuth.get(k);
      if (!current || !checkIsRunByPty(current, child)) return; // cancelled/replaced
      current.output += chunk;
      if (current.infoRelayed) return;
      // Relay only once the URL block is fully rendered (a device code, the poll,
      // or a paste prompt is present) — never a chunk-split half-URL.
      if (!checkIsOAuthInfoReady(current.output)) return;
      const url = parseOpenCodeOAuthUrl(current.output);
      if (!url) return;
      current.infoRelayed = true;
      clearTimeout(current.timeoutTimer);
      const deviceCode = parseOpenCodeDeviceCode(current.output);
      const isPaste = checkIsOpenCodeOAuthPastePrompt(current.output) && !deviceCode;
      // Loopback (browser) flow: the CLI redirects to localhost, which a REMOTE
      // browser can't reach — so we relay the URL and bridge the callback the user
      // pastes back (either the full callback URL or the bare code, completed with
      // the stored state). Parse the completion target now, while the authorize
      // URL (with state) is fully rendered.
      const isLoopback = !deviceCode && !isPaste && checkIsLoopbackOAuthFlow(current.output);
      if (deviceCode) {
        void replyToThread(key, t('connect.oauth_device', { account: accountTitle, url, code: deviceCode }));
      } else {
        void replyToThread(key, t('connect.oauth_url_only', { account: accountTitle, url }));
      }
      if (isPaste) {
        current.awaitingReply = true;
        void replyToThread(key, appendEscToCancelHint(t('connect.oauth_paste')));
      } else if (isLoopback) {
        const details = parseOAuthAuthorizeDetails(current.output);
        current.isLoopback = true;
        current.redirectPort = details.redirectPort;
        current.redirectPath = details.redirectPath;
        current.oauthState = details.state;
        current.awaitingReply = true;
        void replyToThread(key, appendEscToCancelHint(t('connect.oauth_loopback')));
      } else {
        void replyToThread(key, t('connect.oauth_waiting'));
      }
    });

    child.onExit(({ exitCode }) => {
      void onOpenCodeOAuthExit(key, child, exitCode);
    });
    await reportEndedSignIns();
  }

  function checkIsRunByPty(pending: PendingOpenCodeOAuth, child: IPty): boolean {
    return pending.driver.kind === 'pty' && pending.driver.pty === child;
  }

  /**
   * Start the attempt on the account's server, relay what it says, and ask how it stands until it ends: completed, failed,
   * expired, or its server gone. A flow cancelled or replaced meanwhile says nothing.
   */
  async function runServerSignIn(key: SessionKey, pending: PendingOpenCodeOAuth, driver: OpenCodeServerSignInDriver, methodId: string): Promise<void> {
    const k = keyToString(key);
    const checkIsCurrent = (): boolean => pendingOpenCodeOAuth.get(k) === pending;
    // Cancelled, or the account removed, while the topic was told of its earlier sign-in: asking for the adapter would start a server.
    if (!checkIsCurrent()) return;
    if (pending.profile !== undefined && rereadOpenCodeProfile(pending.profile) === undefined) {
      pendingOpenCodeOAuth.delete(k);
      await replyToThread(key, t('connect.accountGone', { name: pending.account.name }));
      return;
    }
    let attempt: ProviderSignInAttempt;
    try {
      const adapter = pending.profile ? getOpenCodeProfileAdapter(pending.profile) : getAdapter('opencode');
      if (!adapter.startProviderSignIn) throw new Error('this OpenCode runs no sign-in of its own');
      attempt = await adapter.startProviderSignIn(pending.providerId, methodId);
    } catch (e) {
      console.warn(`[connect] ${k} the sign-in could not be started:`, e instanceof Error ? e.message : e);
      if (!checkIsCurrent()) return;
      pendingOpenCodeOAuth.delete(k);
      await reportOpenCodeSignInFailure(key, pending.account, pending.profile, getSignInReason(e instanceof Error ? e.message : String(e)));
      return;
    }
    if (!checkIsCurrent()) {
      cancelServerAttempt(attempt);
      return;
    }
    driver.attempt = attempt;
    await relayServerSignIn(key, pending, attempt);
    while (checkIsCurrent()) {
      await sleep(signInPollMs);
      if (checkIsCurrent()) await checkServerSignIn(key, pending, driver, attempt);
    }
  }

  async function relayServerSignIn(key: SessionKey, pending: PendingOpenCodeOAuth, attempt: ProviderSignInAttempt): Promise<void> {
    pending.infoRelayed = true;
    const account = formatOpenCodeAccountTitle(pending.account);
    const { url, deviceCode } = attempt;
    if (deviceCode !== null) await replyToThread(key, t('connect.oauth_device', { account, url, code: deviceCode }));
    else await replyToThread(key, t('connect.oauth_url_only', { account, url }));
    const redirect = parseOAuthAuthorizeDetails(url);
    if (attempt.isCodePasted && deviceCode === null) {
      pending.awaitingReply = true;
      await replyToThread(key, appendEscToCancelHint(t('connect.oauth_paste')));
    } else if (redirect.isLoopback && deviceCode === null) {
      pending.isLoopback = true;
      pending.redirectPort = redirect.redirectPort;
      pending.redirectPath = redirect.redirectPath;
      pending.oauthState = redirect.state;
      pending.awaitingReply = true;
      await replyToThread(key, appendEscToCancelHint(t('connect.oauth_loopback')));
    } else {
      await replyToThread(key, t('connect.oauth_waiting'));
    }
  }

  function getSignInReason(reason: string | null): string {
    if (!reason) return t('connect.oauth_failed_unknownReason');
    return reason.length > signInReasonMaxLength ? `${reason.slice(0, signInReasonMaxLength - 1)}…` : reason;
  }

  /**
   * Read how the attempt stands and end the flow when it is over. `refusal`: the server refused the code sent to it, which ends
   * the flow too, as a wrong code ends the CLI's.
   */
  async function checkServerSignIn(key: SessionKey, pending: PendingOpenCodeOAuth, driver: OpenCodeServerSignInDriver, attempt: ProviderSignInAttempt, refusal?: string): Promise<void> {
    const k = keyToString(key);
    let state: ProviderSignInState;
    try {
      state = await attempt.readState();
      driver.missedReads = 0;
    } catch (e) {
      driver.missedReads += 1;
      // The attempt goes with its server.
      state = driver.missedReads < signInMissedReadsMax ? { status: 'pending' } : { status: 'failed', reason: e instanceof Error ? e.message : String(e) };
    }
    if (state.status === 'pending' && (refusal !== undefined || Date.now() > attempt.expiresAt)) state = { status: 'failed', reason: refusal ?? null };
    if (state.status === 'pending' || pendingOpenCodeOAuth.get(k) !== pending) return;
    pendingOpenCodeOAuth.delete(k);
    const { profile, account } = pending;
    if (profile !== undefined && rereadOpenCodeProfile(profile) === undefined) {
      await replyToThread(key, t('connect.accountGone', { name: account.name }));
      return;
    }
    if (state.status === 'failed') {
      cancelServerAttempt(attempt);
      await reportOpenCodeSignInFailure(key, account, profile, getSignInReason(state.reason));
      return;
    }
    await reportOpenCodeSignInSuccess(key, pending, profile?.dataHome ?? getOpenCodeDefaultDataHome(resolveDataDir()));
  }

  /** Success names the account and, for a ChatGPT subscription, its email and plan, plus the `/limits_autoswitch` note. */
  async function reportOpenCodeSignInSuccess(key: SessionKey, { account, providerId, profile }: PendingOpenCodeOAuth, dataHome: string): Promise<void> {
    const details = formatChatGptIdentity(readOpenCodeAccountIdentity(dataHome, providerId));
    const confirmation = t('connect.oauth_success', { name: account.name, provider: details === '' ? account.providerName : `${account.providerName} · ${details}` });
    await replyToThread(key, appendLimitsListNote(confirmation, account.name, ports.checkIsOpenCodeAccountMissingFromLimitsList?.(providerId, profile?.id) === true));
    // After the confirmation: what goes on by itself is said under it.
    await ports.onOpenCodeAccountSignedIn?.({ provider: providerId, account: profile?.id });
  }

  /**
   * @description Handle the user's reply to a pending OAuth flow. The reply is
   * classified URL-FIRST, then as a bare code (requested behaviour): recognise a
   * pasted callback link first, otherwise a validated code — a value that is
   * neither (an ordinary chat message like "я перезагрузил") is NEVER consumed as
   * a credential, so a stale "awaiting reply" state can't swallow unrelated text.
   *
   *  - LOOPBACK (browser) flow: the pasted callback URL (or a bare code + the
   *    stored `state`) is replayed against the CLI's local callback server on the
   *    host (`127.0.0.1:<port>/auth/callback?…`) — the bot bridges what the remote
   *    browser could not reach. The CLI then exchanges the code and exits.
   *  - PASTE flow: the code is typed into the pty verbatim, or sent to the server's attempt.
   *
   * The user's message is deleted (single-use secret); success/failure comes from
   * {@link onOpenCodeOAuthExit} once the CLI process exits, or from the attempt ({@link checkServerSignIn}).
   * @returns `true` when the reply was consumed as an OAuth reply, `false` when it
   *   was not recognised (caller keeps the flow armed and hints).
   */
  async function submitOpenCodeOAuthReply(
    key: SessionKey,
    text: string,
    messageId: number,
  ): Promise<boolean> {
    const pending = pendingOpenCodeOAuth.get(keyToString(key));
    if (!pending) return false;
    const reply = classifyOpenCodeOAuthReply(text);
    if (reply === null) {
      // Not a link, not a plausible code → do not consume it as a credential.
      await replyToThread(key, appendEscToCancelHint(t('connect.oauth_invalid_reply')));
      return false;
    }

    if (pending.isLoopback) {
      // Complete the loopback exchange on the host, at the CLI's own callback address: the paste gives only the code and state.
      const replay = planLoopbackReplay({
        redirect: { port: pending.redirectPort, path: pending.redirectPath, state: pending.oauthState },
        reply,
      });
      if (replay.kind === 'otherAddress') {
        // A link from some other sign-in still carries a code: it leaves the chat like any pasted secret, and is never replayed.
        await deleteThreadMessage(key, messageId);
        await replyToThread(key, appendEscToCancelHint(t('connect.oauth_otherCallbackAddress')));
        return false;
      }
      if (replay.kind === 'incomplete') {
        await replyToThread(key, appendEscToCancelHint(t('connect.oauth_invalid_reply')));
        return false;
      }
      const completionUrl = replay.url;
      await deleteThreadMessage(key, messageId);
      await replyToThread(key, t('agent.login_code_relayed', { agent: 'OpenCode' }));
      try {
        // The CLI's local callback server exchanges the code and lets the pty exit.
        const res = await fetch(completionUrl, { signal: AbortSignal.timeout(30_000) });
        // Drain the body so the connection closes cleanly; ignore its content.
        await res.text().catch(() => '');
      } catch (e) {
        console.warn(`[connect] ${keyToString(key)} loopback callback replay failed:`, e);
        // The pty is still waiting; onExit will report the eventual outcome, but a
        // transport failure here means it likely won't — surface it now.
        await replyToThread(key, t('connect.oauth_failed', { account: formatOpenCodeAccountTitle(pending.account), reason: t('connect.oauth_failed_unknownReason') }));
      }
      return true;
    }

    // Paste flow: the code goes to whoever runs the sign-in, verbatim.
    await deleteThreadMessage(key, messageId);
    await replyToThread(key, t('agent.login_code_relayed', { agent: 'OpenCode' }));
    const { driver } = pending;
    if (driver.kind === 'pty') {
      driver.pty.write(`${reply.code}\r`);
      return true;
    }
    const { attempt } = driver;
    if (attempt === null) return true;
    try {
      await attempt.submitCode(reply.code ?? '');
    } catch (e) {
      // A wrong code answers a bare error: the attempt's own message says why.
      await checkServerSignIn(key, pending, driver, attempt, e instanceof Error ? e.message : String(e));
    }
    return true;
  }

  /** No sign-in URL within the window → the OAuth-init call was likely blocked. */
  async function onOpenCodeOAuthUrlTimeout(key: SessionKey, child: IPty): Promise<void> {
    const k = keyToString(key);
    const pending = pendingOpenCodeOAuth.get(k);
    if (!pending || !checkIsRunByPty(pending, child) || pending.infoRelayed) return;
    cancelOpenCodeOAuthLogin(key);
    await reportOpenCodeSignInFailure(key, pending.account, pending.profile, parseOpenCodeAuthLoginFailure(pending.output) ?? t('connect.oauth_failed_noLink'));
  }

  /**
   * @description The `opencode auth login` process exited. If the thread's flow is still active, report the outcome:
   * `auth.json` is authoritative (the provider's entry flips to `oauth`), the exit code the fallback for OpenCode's own
   * store (a named login needs both). Success names the account and, for a ChatGPT subscription, its email and plan, plus
   * the `/limits_autoswitch` note; failure gives the CLI's own reason. A cancelled flow already dropped its entry, so this
   * no-ops for it.
   */
  async function onOpenCodeOAuthExit(
    key: SessionKey,
    child: IPty,
    exitCode: number,
  ): Promise<void> {
    const k = keyToString(key);
    const pending = pendingOpenCodeOAuth.get(k);
    if (!pending || !checkIsRunByPty(pending, child)) return; // cancelled/replaced → no report
    clearTimeout(pending.timeoutTimer);
    pendingOpenCodeOAuth.delete(k);
    const { profile, providerId, account } = pending;
    if (profile !== undefined && rereadOpenCodeProfile(profile) === undefined) {
      // Removed while the sign-in ran (and its cancel missed it): whatever the CLI wrote there goes with the login.
      removeOpenCodeProfile(profile);
      await replyToThread(key, t('connect.accountGone', { name: account.name }));
      return;
    }
    const authed = await readOpenCodeProviderAuthed(providerId, profile);
    const isSignedIn = profile ? exitCode === 0 && authed === true : checkIsOpenCodeOAuthSucceeded({ exitCode, authed });
    const adapter = profile ? getOpenCodeProfileAdapter(profile) : getAdapter('opencode');
    const isProviderAuthReloaded = isSignedIn && adapter.reloadProviderAuth ? await adapter.reloadProviderAuth() : false;
    if (!isProviderAuthReloaded) {
      const reason = isSignedIn ? t('connect.oauth_failed_notReloaded') : parseOpenCodeAuthLoginFailure(pending.output) ?? t('connect.oauth_failed_unknownReason');
      // Signed in but not reloaded keeps its sign-in: only a login that holds none is over.
      if (isSignedIn) await replyToThread(key, t('connect.oauth_failed', { account: formatOpenCodeAccountTitle(account), reason }));
      else await reportOpenCodeSignInFailure(key, account, profile, reason);
      return;
    }
    await reportOpenCodeSignInSuccess(key, pending, getOpenCodeLoginDataHome(profile));
  }

  /**
   * @description `/esc` while a sign-in waits for pasted input: cancel whichever flow the
   * thread has (the json-stream `/login`, the `/connect` OAuth) in one shared step — the
   * caller confirms to the topic. Returns `false` when nothing was pending, so `/esc`
   * keeps its ordinary meaning (interrupt the agent) in that case.
   */
  function cancelPendingLogin(key: SessionKey): boolean {
    const k = keyToString(key);
    const hadPending = pendingAuthLogins.has(k) || pendingOpenCodeOAuth.has(k);
    const cancelledProfile = pendingOpenCodeOAuth.get(k)?.profile;
    cancelClaudeAuthLogin(key);
    cancelOpenCodeOAuthLogin(key);
    endOpenCodeSignInWithoutLogin(cancelledProfile);
    return hadPending;
  }

  /**
   * @description Stop every sign-in of the named login `profileId` — called before the login is removed, so no flow writes a
   * credential into it afterwards. Each topic whose sign-in stops is told, and its next message is no longer taken as a code.
   */
  async function cancelOpenCodeOAuthLoginsOfAccount(profileId: string): Promise<void> {
    const stopped = [...pendingOpenCodeOAuth.values()].filter((pending) => pending.profile?.id === profileId);
    for (const pending of stopped) cancelOpenCodeOAuthLogin(pending.key);
    for (const pending of stopped) await replyToThread(pending.key, t('connect.accountGone', { name: pending.account.name }));
  }

  /** Whether an OpenCode OAuth sign-in of `providerId` is under way in any topic, for the named login `profileId` (absent = the store login). */
  function checkIsOpenCodeSignInRunning(providerId: string, profileId?: string): boolean {
    return [...pendingOpenCodeOAuth.values()].some((pending) => pending.providerId === providerId && pending.profile?.id === profileId);
  }

  /**
   * Whether the topic's sign-in takes the next typed text, or will once its link is out. One that only waits for the browser (a device
   * code) never does.
   */
  function checkIsSignInTextDue(key: SessionKey): boolean {
    const k = keyToString(key);
    const openCodeSignIn = pendingOpenCodeOAuth.get(k);
    return pendingAuthLogins.has(k) || (openCodeSignIn !== undefined && (openCodeSignIn.awaitingReply || !openCodeSignIn.infoRelayed));
  }

  /** Whether any topic has a sign-in flow in flight — the bot must not restart under it (the updater waits). */
  function checkIsAnyLoginInProgress(): boolean {
    return pendingAuthLogins.size > 0 || pendingOpenCodeOAuth.size > 0;
  }

  return {
    cancelPendingLogin,
    endPendingSignIns,
    endSignInsForQuestion,
    checkIsSignInTextDue,
    checkIsAnyLoginInProgress,
    checkIsAuthLoginAwaitingCode,
    cancelClaudeAuthLogin,
    startClaudeAuthLogin,
    submitClaudeAuthLoginCode,
    checkIsOpenCodeOAuthAwaitingReply,
    cancelOpenCodeOAuthLogin,
    cancelOpenCodeOAuthLoginsOfAccount,
    checkIsOpenCodeSignInRunning,
    startOpenCodeOAuthLogin,
    submitOpenCodeOAuthReply,
  };
}
