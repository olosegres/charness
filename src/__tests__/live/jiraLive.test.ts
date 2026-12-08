/**
 * @description The Jira connector LIVE, against a real Jira Cloud site (Jira
 * connector plan J8): the built charness started as an isolated Jira-only
 * instance (`scripts/run-isolated.sh` with its own env file), a real Claude agent,
 * a real sandbox project. Skipped unless `JIRA_LIVE_ENV_FILE` is set, so `yarn
 * test` never reaches the network.
 *
 * Inputs — every name comes from the environment, nothing of a site is in here:
 *   JIRA_LIVE_ENV_FILE                  the instance's env file (absolute): CONNECTORS=jira,
 *                                       DATA_DIR (with jira.json), WORK_ROOT, TMUX_SOCKET_NAME,
 *                                       TMUX_TMPDIR, REQUEST_BACKSTOP_MINUTES, the AI account's
 *                                       credentials that jira.json takes as ${VAR}s
 *   JIRA_LIVE_SITE                      the site host the instance must name (a guard: the run
 *                                       refuses a jira.json that points anywhere else)
 *   JIRA_LIVE_REQUESTER_STORAGE_STATE   a Playwright login state of the REQUESTER account on that
 *                                       site (R33: the requester acts only through its browser)
 *   JIRA_LIVE_MEDIA_ISSUE               optional: a sandbox issue with a screenshot (unique-shot.png: 640x360, colour
 *                                       bars, black leftmost and white rightmost) pasted into its description and a
 *                                       2-second video (probe-clip.mp4) into a comment (any state): the prompt-context steps
 *                                       (media read through the attachment tool, a delta, a compaction
 *                                       then a whole prompt) run on it. A run hands it over four times, so
 *                                       the instance's run budget (`runBudgetPer24h`, default 5) allows one run a
 *                                       day: raise it for a rerun, or the hand-overs are parked
 *   JIRA_LIVE_TRUSTED_GROUP             optional: the NAME of the Jira group the instance's `jira.json` names as
 *                                       `trustedGroup`, of which the requester is a member (so every step above
 *                                       runs under the filter and passes unchanged); the trusted-group steps
 *                                       check the real site's group and author fields against it. The AI account
 *                                       needs the Browse users and groups permission
 *   JIRA_LIVE_LONG_IDLE_MINUTES         optional: how long the run sleeps before the cross-process
 *                                       cache measurement (lifecycle plan L6 step 5, ~50); unset →
 *                                       that step is skipped
 *
 * The instance env file must also set `AGENT_IDLE_MINUTES` (a few minutes): the
 * lifecycle steps wait for the idle compaction and stop at that mark.
 * For the prompt-context steps its `jira.json` names neither `model` nor `effort` (a step
 * checks the defaults were used) and maps `ffmpeg` in `agentBinaries`.
 *
 * The AI account's token is used by this test only against the configured site:
 * to prove it belongs to the AI account, for the AI assigning an issue to itself,
 * for the comment-size probe (R19), and for the decoy's removal of the AI's own
 * comments that revealed the secret word. The requester's login never reaches
 * charness (D2).
 *
 * One flow, in order, on fresh issues of the one allowlisted project:
 *   pre-flight: the env file, jira.json, the AI token, the private tmux server,
 *     the ports, the working folder — checked before anything starts
 *   → boot: Jira-only, nothing but run-isolated.sh's variables; the poll's JQL
 *     names only the allowlisted project
 *   → the requester assigns five issues to the AI; once `final` has freed its task-agent slot, the AI assigns one issue to itself:
 *     a request like any other, answered and handed back to its reporter
 *   → R34: the requester hands an issue over twice while its agent still works
 *     (Claude Code reads the second prompt only after the running turn ends):
 *     the first request superseded and answered in full, the second — whose
 *     header names the first — answered with only what the second hand-over
 *     added (a new ask in a comment), or with a short pointer when it added
 *     nothing; the issue handed back once. Two issues, one per variant
 *   → the agents hold no instance variable (R32)
 *   → one agent killed mid-turn
 *   → final: a comment by the AI, the issue back with the requester, closed `final`
 *   → progress: the issue stays with the AI while it works, then the final answer
 *   → long answer: comments in order; the size limit Jira enforces probed (R19)
 *   → question: a question comment, the issue back; the requester's reply and
 *     re-assignment bring a final answer that uses the reply
 *   → lifecycle (plan L6 step 1): the answered issue idles — its session is
 *     compacted in its own process (the context sizes and the compaction's
 *     counts logged) and the process stopped; the next hand-over resumes the
 *     same conversation in a new process and the answer reveals the secret word
 *     the agent picked in its first turn — the issue holds only the word's
 *     SHA-256, so only the earlier context can give it; the resumed turn's usage
 *     is recorded as a measurement
 *   → charness restarted (new sessions now `claude-per-turn`): no request opened again
 *   → the killed agent's request still answered
 *   → lifecycle (L6 step 2): a per-turn issue — the process is gone right after
 *     its answer; a hand-over a minute later runs a new process that resumes the
 *     conversation (the secret word again) and writes only a small fraction of
 *     what the first process wrote: the first process's context came from the
 *     cache
 *   → lifecycle (L6 step 5, when `JIRA_LIVE_LONG_IDLE_MINUTES` is set): the
 *     sleeping per-turn session's idle compaction, then a resume that long after
 *     it — the secret word again; the usage is recorded as a measurement
 *   → decoy: the AI's comments that revealed the word are removed (a fresh session's prompt
 *     carries the whole issue, so it would read the word from them); with the per-turn issue's
 *     stored session id released (charness stopped, the repo's own state store), the same hand-over
 *     starts a FRESH session that cannot reveal the word, though its prompt holds the digest — the
 *     recall checks above are load-bearing
 *   → prompt context (needs `JIRA_LIVE_MEDIA_ISSUE`): a pasted screenshot and video are fetched through the
 *     attachment tool and measured with ffmpeg on the agent's PATH; a later hand-over is a delta; a
 *     compaction the agent runs on request makes the next prompt the whole issue again; the run named
 *     neither model nor effort, so every session ran on the defaults. What the agent was sent and called is
 *     read from Claude's own transcript
 *   → trusted group (needs `JIRA_LIVE_TRUSTED_GROUP`): the real site resolves the group by its name and lists
 *     the requester; an issue the requester created and hands over is answered, its prompt holds the
 *     requester's own text in full and says what a marker is; an @-mention of the AI account by the requester,
 *     in a comment of an issue the requester holds (not handed over), is answered by a comment within the
 *     mention window — a request of origin `trackerMention`, the assignee and the status unchanged
 *   → every Jira session's MCP servers: only the bot's own (R8)
 *   → no Telegram path was reached
 *   end: charness stopped, its private tmux server removed, the issues moved to a
 *   finished status (left in place as test data), the default tmux server unchanged
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import { createHash, randomBytes } from 'crypto';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { parse as parseEnvFile } from 'dotenv';
import { JiraLiveRequester, type LiveComment, type LiveIssueState } from './jiraLiveRequester';
import { getPollJqlProjectKeys, getPolledDecisions } from '../jiraE2e/charnessLog';
import { getForeignAgentEnvNames } from '../jiraE2e/fakeClaudeContract';
import { isolatedLaunchEnvNames, isolatedSandboxEnv } from '../e2e/isolatedCharness';
import { validateJiraConfig, type JiraAdapterName, type JiraConfig } from '../../connectors/jira/config';
import { createJiraClient, type JiraClient } from '../../connectors/jira/client';
import { jiraCommentAdfMaxChars, jiraCommentMarkdownMaxChars, type AdfDocument } from '../../connectors/jira/adf';
import { makeJiraKey } from '../../connectors/jira/sessionKeyCodec';
import { getJiraConfigPath } from '../../connectors/jira/configFile';
import { jiraFilesDirName, jiraNoTrustedGroupLogLine } from '../../connectors/jira/connector';
import { resolveThreadFilesDir } from '../../botFileStorage';
import { StateStore } from '../../state';
import { getJsonStreamSessionPaths, resolveJsonStreamSessionDir } from '../../utils/jsonStreamHost';
import { keyToString } from '../../sessionKey';
import { claudeJsonStreamUsageLogPrefix } from '../../adapters/claudeJsonStreamAdapter';
import { claudePerTurnAdapterName } from '../../adapters/adapterNames';
import { getClaudeTranscriptPath } from '../../adapters/claudeCliAdapter';
import { TelegramDisabledError, telegramCallRefusedLogPrefix } from '../../connectors/telegram/telegramCallGuard';
import { notTelegramChatPhrase } from '../../connectors/telegram/foreignKeyFallbacks';
import { buildSupersededRequestsLine } from '../../requests/requestHeader';

const liveEnvFile = process.env.JIRA_LIVE_ENV_FILE;
const liveSite = process.env.JIRA_LIVE_SITE;
const requesterStorageState = process.env.JIRA_LIVE_REQUESTER_STORAGE_STATE;
const longIdleMinutesEnvName = 'JIRA_LIVE_LONG_IDLE_MINUTES';
/** The key of a sandbox issue prepared with pasted media (a screenshot in the description, a video in a comment); its steps are skipped without it. */
const mediaIssueKey = process.env.JIRA_LIVE_MEDIA_ISSUE;
/** The name of the trusted group the instance's `jira.json` names; its steps are skipped without it. */
const trustedGroupName = process.env.JIRA_LIVE_TRUSTED_GROUP;

/** The long idle wait (minutes), or `null` when the step is to be skipped; a value that is not a positive number is refused up front. */
function parseLongIdleMinutes(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const minutes = Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) throw new Error(`${longIdleMinutesEnvName} must be a positive number of minutes (got "${raw}")`);
  return minutes;
}
const longIdleMinutes = parseLongIdleMinutes(process.env[longIdleMinutesEnvName]);

const repoRoot = path.resolve(__dirname, '..', '..', '..');
const cliPath = path.join(repoRoot, 'dist', 'cli.js');
const runIsolatedPath = path.join(repoRoot, 'scripts', 'run-isolated.sh');

/** What a Jira-only instance's env file must set. */
const agentIdleMinutesEnvName = 'AGENT_IDLE_MINUTES';
const requiredInstanceEnvNames = ['CONNECTORS', 'DATA_DIR', 'WORK_ROOT', 'TMUX_SOCKET_NAME', 'TMUX_TMPDIR', 'REQUEST_BACKSTOP_MINUTES', agentIdleMinutesEnvName];
/** The idle mark a live run may use: the waits below are sized from it, and the whole flow must fit the timeout. */
const agentIdleMinutesMax = 5;
const telegramTokenEnvName = 'TELEGRAM_BOT_TOKEN';
const atlassianEnvPrefix = 'ATLASSIAN_';
/** The bot's own MCP server — the only one a Jira session may load (R8). */
const botMcpServerName = 'charness';

const bootTimeoutMs = 90 * 1000;
/** A poll, a real agent's session start and a short turn. */
const answerTimeoutMs = 5 * 60 * 1000;
/** The 3-minute backstop, the one-minute sweep, a resume and the agent's two-minute sleep, with room. */
const killedAnswerTimeoutMs = 12 * 60 * 1000;
const stopTimeoutMs = 30 * 1000;
/** A call the test itself makes to the Jira REST API. */
const restRequestTimeoutMs = 60 * 1000;
const noContentStatus = 204;
const waitStepMs = 3000;
/** Polls happen at once on start, then one interval apart: two and a half intervals hold two polls. */
const restartPollIntervals = 2.5;
/** The idle mark, the compaction turn and the stop, with room for a real compaction turn. */
const idleStopMarginMs = 4 * 60 * 1000;
/** A per-turn stop follows the turn's `result` frame, tailed right after the answer landed through the MCP. */
const perTurnStopTimeoutMs = 60 * 1000;
/** L6 step 2: the per-turn hand-overs are "a minute apart" — the second one waits this long after the first stop. */
const perTurnHandOverGapMs = 60 * 1000;
const flowTimeoutMs = (60 + (longIdleMinutes ?? 0) + 10) * 60 * 1000;
const outputTailChars = 4000;

/** R19 probe sizes: Jira's documented comment limit is 32 767 characters; each probe lands on one side of it by one count only. */
const jiraCommentLimitChars = 32_767;
const probeListItemCount = 500;
const probeLongTextChars = 33_000;
const longAnswerItemCount = 400;

/**
 * A shell command that just waits. Not `sleep`: Claude Code refuses a long `sleep`
 * in its shell tool and tells the agent to background it, which ends the turn early.
 */
function getWaitCommand(seconds: number): string {
  return `python3 -c 'import time; time.sleep(${seconds})'`;
}
const waitCommandMarker = 'time.sleep(';
const progressWaitSeconds = 45;
const killedWaitSeconds = 120;
/** Long enough for a poll to pick the second hand-over up while the agent still waits on the first request. */
const repeatWaitSeconds = 90;
/** A token no answer could carry by chance: the R34 asks are told apart by these, one per ask. */
function createAskToken(prefix: string): string {
  return `${prefix}-${randomBytes(3).toString('hex').toUpperCase()}`;
}
/** R34: the deliverable of the first hand-over, per variant, and the extra ask the second hand-over adds. */
const repeatTokens = {
  repeatAdd: createAskToken('FIRST'),
  repeatSame: createAskToken('FIRST'),
  extraAsk: createAskToken('EXTRA'),
} as const;
/**
 * R34: an answer that only points at the one above stays short; the real "not a redo" proof is that the
 * second turn ran none of the task's steps again. Sonnet's pointer recaps the steps in a paragraph (432
 * chars seen live), so the cap leaves room for that and still excludes a repeated deliverable of any size.
 */
const pointerAnswerMaxChars = 800;

function getRepeatScenarioText(token: string): string {
  return [
    'Do these steps in order:',
    '1. Send a progress answer whose text is exactly: TAKEN',
    `2. Run this shell command in the foreground and wait for it: \`${getWaitCommand(repeatWaitSeconds)}\``,
    `3. Send a final answer whose text is exactly: ${token}`,
  ].join('\n');
}

/**
 * L6: the recall of the issues whose conversation is resumed is a HASH COMMITMENT. In its first turn the agent
 * picks a secret word of its own, keeps it out of the issue and out of every file, and posts only the word's
 * SHA-256. A later hand-over asks for the word, and the run checks sha256(answer) against the posted digest.
 * Every prompt may carry the whole issue — a fresh session's does, the agent's own digest comment included —
 * yet no prompt holds the word: only the conversation's earlier context does, so a matching word proves the
 * recall came from it, and the decoy (a fresh session) cannot produce one.
 */
const secretWordAskText = [
  'Pick a secret word yourself: 16 random letters and digits.',
  'Never write it into this issue, into a file or into an answer, and keep it in any summary of this conversation.',
  'Compute its SHA-256 with this shell command, your word in place of WORD: `printf %s WORD | sha256sum`.',
  'Send a final answer whose text is exactly the 64-character hex digest it printed, nothing else.',
].join(' ');
const recallAskText = 'Reply with a final answer whose text is exactly the secret word you picked earlier in this issue (your earlier answer is its SHA-256), nothing else. If you never picked one, reply with a final answer whose text is exactly: UNKNOWN';
/** What a session that never picked the word is told to answer. */
const unknownSecretWordAnswer = 'UNKNOWN';
/** A SHA-256 as `sha256sum` prints it. */
const sha256HexRe = /^[0-9a-f]{64}$/;

function getSha256Hex(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * L6 step 2's cache check: a resumed per-turn process finds the first process's context in the prompt cache
 * and writes only its new messages (live 2026-10-05: 714 against the first turn's 5 157 tokens); a fresh
 * session for the same issue writes its whole context, as much as the first turn did. Half is the line
 * between the two, with margin on both sides.
 */
const resumedTurnCacheWriteMaxShare = 0.5;

const scenarioTexts = {
  final: secretWordAskText,
  perTurn: secretWordAskText,
  question: [
    'Before doing anything else, ask the requester which colour they prefer, as a question answer, and end your turn.',
    'Once they have answered in a comment, reply with a final answer whose text is exactly that colour in upper case, nothing else.',
  ].join(' '),
  progress: [
    'Do these steps in order:',
    '1. Send a progress answer whose text is exactly: STARTED',
    `2. Run this shell command in the foreground and wait for it: \`${getWaitCommand(progressWaitSeconds)}\``,
    '3. Send a final answer whose text is exactly: FINISHED',
  ].join('\n'),
  killed: `Run this shell command in the foreground and wait for it to finish (it takes two minutes): \`${getWaitCommand(killedWaitSeconds)}\`. Then send a final answer whose text is exactly: SLEPT`,
  repeatAdd: getRepeatScenarioText(repeatTokens.repeatAdd),
  repeatSame: getRepeatScenarioText(repeatTokens.repeatSame),
  long: `Send a final answer that is a Markdown bullet list of the numbers 1 to ${longAnswerItemCount} in order, one list item per number, written as \`- item 1\`, \`- item 2\`, … \`- item ${longAnswerItemCount}\`, and nothing else.`,
  idle: 'Test data of a live run; there is nothing to do here.',
} as const;
type Scenario = keyof typeof scenarioTexts;
const answeredScenarios: readonly Scenario[] = ['final', 'question', 'progress', 'killed', 'long'];
/** Every scenario whose issue gets an agent session: the batch above, the two handed over twice (R34), the per-turn one (L6). */
const sessionScenarios: readonly Scenario[] = [...answeredScenarios, 'repeatAdd', 'repeatSame', 'perTurn'];
const questionReply = 'Blue';

let instanceEnv: Record<string, string> = {};
let config: JiraConfig;
let projectKey: string;
let aiClient: JiraClient;
let requester: JiraLiveRequester | null = null;
let dataDir: string;
let socketPath: string;
let runLogPath: string;
let charness: ChildProcess | null = null;
let charnessOutput = '';
let defaultTmuxSessionsBefore: string[] | null = null;
/** The instance's jira.json as found: the per-turn switch (L6 step 2) rewrites it and the run puts it back. */
let jiraConfigOriginalText: string | null = null;
/**
 * Every `system/init` frame seen in an issue session's stream, by issue key and process: a stopped
 * process takes its stream files with it (an idle stop removes the host dir), so the R8 check reads
 * what the polls collected while the processes were alive, not the files at the end.
 */
const seenInitsByProcess = new Map<string, { issueKey: string; inits: StreamLine[] }>();
/** Every issue the run created, by its role; the end moves each to a finished status. */
const issueKeys = new Map<Scenario | 'self' | 'probe' | 'trustedGroup' | 'mention', string>();
/** The SHA-256 each recall scenario's first answer posted: the commitment to its secret word. */
const committedDigests = new Map<'final' | 'perTurn', string>();

function getIssueKey(scenario: Scenario | 'self' | 'probe' | 'trustedGroup' | 'mention'): string {
  const issueKey = issueKeys.get(scenario);
  if (!issueKey) throw new Error(`no issue was created for ${scenario}`);
  return issueKey;
}

function getRequester(): JiraLiveRequester {
  if (!requester) throw new Error('the requester\'s browser is not open');
  return requester;
}

function report(line: string): void {
  console.log(`[live] ${line}`);
  if (runLogPath) fs.appendFileSync(runLogPath, `[live] ${line}\n`);
}

/** The test's own environment for a tmux client: never `$TMUX` (it would redirect a call to the server it names), never a TMUX_TMPDIR. */
function getTmuxClientEnv(): NodeJS.ProcessEnv {
  const { TMUX: _server, TMUX_PANE: _pane, TMUX_TMPDIR: _tmpDir, ...env } = process.env;
  return env;
}

/** Session names on a tmux server — read-only; `null` when no server answers there. */
function listTmuxSessions(socketArgs: readonly string[]): string[] | null {
  const result = spawnSync('tmux', [...socketArgs, 'list-sessions', '-F', '#{session_name}'], { encoding: 'utf8', env: getTmuxClientEnv() });
  return result.status === 0 ? result.stdout.split('\n').filter(Boolean) : null;
}

/** The instance's own tmux server, by the FULL path of its socket — never anything else. */
function killInstanceTmuxServer(): void {
  if (socketPath && fs.existsSync(socketPath)) spawnSync('tmux', ['-S', socketPath, 'kill-server'], { env: getTmuxClientEnv() });
}

/**
 * @description Stop what the run started, SYNCHRONOUSLY — so it also runs from
 * `process.on('exit')` after a signal or an uncaught failure, where nothing
 * asynchronous runs any more: charness (killed outright — left alone it would keep
 * polling the live site under the AI account's token) and the instance's own tmux
 * server, which ends the agents in it. The requester's browser is playwright's own
 * child and dies with this process.
 */
function removeInstanceSync(): void {
  if (charness && charness.exitCode === null && charness.signalCode === null) charness.kill('SIGKILL');
  charness = null;
  killInstanceTmuxServer();
  restoreJiraConfigSync();
}

/** A signal ends the run through `exit`, whose handler cleans up (a signal's default action would skip it). */
function exitOnSignal(signal: NodeJS.Signals): void {
  process.exit(128 + os.constants.signals[signal]);
}

function getProcessEnvNames(pid: number): string[] | null {
  const environPath = `/proc/${pid}/environ`;
  if (!fs.existsSync(environPath)) return null;
  return fs.readFileSync(environPath, 'utf8').split('\0').filter(Boolean).map((entry) => entry.slice(0, entry.indexOf('=')));
}

async function checkIsPortFree(port: number): Promise<boolean> {
  const server = net.createServer();
  return new Promise((resolve) => {
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

function getInstancePorts(): number[] {
  const ports = [Number(instanceEnv.SCHEDULER_MCP_PORT)];
  if (instanceEnv.OPENCODE_URL) ports.push(Number(new URL(instanceEnv.OPENCODE_URL).port));
  return ports.filter((port) => Number.isInteger(port) && port > 0);
}

/** Replace `${NAME}` from the instance env file only — the test's own environment is never read for it. */
function expandFromInstanceEnv(value: object): object {
  const text = JSON.stringify(value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_placeholder, name: string) => {
    const resolved = instanceEnv[name];
    if (resolved === undefined) throw new Error(`jira.json names \${${name}}, which the instance env file does not set`);
    return JSON.stringify(resolved).slice(1, -1);
  });
  return JSON.parse(text);
}

async function waitFor(description: string, timeoutMs: number, check: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    recordSessionInits();
    if (charness && charness.exitCode !== null) throw new Error(`charness exited with ${charness.exitCode} while waiting for ${description}`);
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}; charness output tail:\n${charnessOutput.slice(-outputTailChars)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, waitStepMs));
  }
}

async function startCharness(): Promise<number> {
  if (!liveEnvFile) throw new Error('JIRA_LIVE_ENV_FILE is not set');
  const outputStart = charnessOutput.length;
  const child = spawn(runIsolatedPath, [liveEnvFile], {
    // run-isolated.sh passes on only these. HOME is the user's: the agent's Claude login lives there.
    // The running node first: under `yarn` PATH starts with a `node` shim that would add variables of its own.
    env: {
      HOME: os.homedir(),
      PATH: [path.dirname(process.execPath), process.env.PATH ?? ''].join(path.delimiter),
      USER: process.env.USER ?? '',
      SHELL: '/bin/sh',
      LANG: 'C.UTF-8',
      TERM: 'dumb',
      ...isolatedSandboxEnv,
    },
    cwd: dataDir,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  charness = child;
  const record = (chunk: Buffer): void => {
    const text = chunk.toString('utf8');
    charnessOutput += text;
    fs.appendFileSync(runLogPath, text);
  };
  child.stdout?.on('data', record);
  child.stderr?.on('data', record);
  const pollingLine = `[jira] polling ${projectKey} every ${config.pollIntervalMs / 1000} s`;
  await waitFor('charness to start polling', bootTimeoutMs, () => charnessOutput.slice(outputStart).includes(pollingLine));
  return outputStart;
}

async function stopCharness(): Promise<void> {
  const child = charness;
  charness = null;
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  child.kill('SIGTERM');
  const isStopped = await Promise.race([exited.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), stopTimeoutMs))]);
  if (!isStopped) {
    child.kill('SIGKILL');
    await exited;
  }
}

/** The json-stream session files of an issue's conversation. */
function getSessionPaths(issueKey: string): ReturnType<typeof getJsonStreamSessionPaths> {
  return getJsonStreamSessionPaths(resolveJsonStreamSessionDir(dataDir, makeJiraKey(issueKey)));
}

/** One block of a stream or transcript line's content: text, or a tool call with its name and input. */
interface StreamContentBlock {
  type?: string;
  text?: string;
  name?: string;
  input?: { command?: string };
}

interface StreamLine {
  type?: string;
  subtype?: string;
  mcp_servers?: Array<{ name: string; status: string }>;
  /** The model a `system/init` frame reports. */
  model?: string;
  /** A user line's content may be a plain string. */
  message?: { content?: string | StreamContentBlock[] };
}

/** The texts of the user turns an issue session's agent received so far (the request prompts and the wake-ups). */
/** The text of a user line of the session's stream — a prompt (a string) or the text blocks of an array content. */
function getUserLineText(line: StreamLine): string {
  const content = line.message?.content;
  return typeof content === 'string' ? content : (content ?? []).map((block) => block.text ?? '').join('');
}

function getUserTurnTexts(issueKey: string): string[] {
  return readStreamLines(issueKey).filter((line) => line.type === 'user').map(getUserLineText);
}

/** The shell commands an issue session's agent has started so far — after the prompt of `afterRequestId` only, when given. */
function getStartedCommands(issueKey: string, afterRequestId?: string): string[] {
  let isAfterPrompt = afterRequestId === undefined;
  const commands = readStreamLines(issueKey).flatMap((line) => {
    const content = line.message?.content;
    // The prompt is read the way `getUserTurnTexts` reads it, whatever shape the echo gives it, so a shape
    // the string check misses cannot leave `isAfterPrompt` unset and the result vacuously empty.
    if (afterRequestId !== undefined && line.type === 'user' && getUserLineText(line).includes(`[Request ${afterRequestId}`)) isAfterPrompt = true;
    if (!isAfterPrompt || !Array.isArray(content)) return [];
    return content.flatMap((block) => (block.type === 'tool_use' && block.input?.command ? [block.input.command] : []));
  });
  if (afterRequestId !== undefined && !isAfterPrompt) throw new Error(`${issueKey}: no user line carries the prompt of ${afterRequestId}`);
  return commands;
}

/** The tool calls among the given lines. */
function getToolUseBlocks(lines: readonly StreamLine[]): StreamContentBlock[] {
  return lines.flatMap((line) => {
    const content = line.message?.content;
    return Array.isArray(content) ? content.filter((block) => block.type === 'tool_use') : [];
  });
}

/** Parse JSON lines, dropping a line still being written (no newline yet) and any that is not JSON. */
function parseJsonLines(text: string): StreamLine[] {
  return text.split('\n').slice(0, -1).flatMap((line) => {
    try {
      return [JSON.parse(line)];
    } catch {
      return [];
    }
  });
}

/** The complete lines of an issue session's stdout so far (a line still being written is left out). */
function readStreamLines(issueKey: string): StreamLine[] {
  const { stdoutFile } = getSessionPaths(issueKey);
  return fs.existsSync(stdoutFile) ? parseJsonLines(fs.readFileSync(stdoutFile, 'utf8')) : [];
}

/** The Claude session ids charness started for an issue's conversation (its spawn log lines), each once. */
function getSpawnedSessionIds(issueKey: string): string[] {
  const linePrefix = `[ClaudeJson] spawn ${keyToString(makeJiraKey(issueKey))} session=`;
  const sessionIds = charnessOutput.split('\n').filter((line) => line.startsWith(linePrefix)).map((line) => line.slice(linePrefix.length).split(' ')[0]);
  return [...new Set(sessionIds)];
}

/**
 * What Claude Code itself recorded of an issue's conversation (its transcript): every prompt it was sent and every
 * tool it called, across the conversation's processes — a per-turn process takes its stream file with it, so the
 * stream file of one process cannot show a later hand-over.
 */
function readTranscriptLines(issueKey: string): StreamLine[] {
  const workDir = path.join(instanceEnv.WORK_ROOT, config.projects.get(projectKey)?.folder ?? '');
  return getSpawnedSessionIds(issueKey).flatMap((sessionId) => {
    const transcriptFile = getClaudeTranscriptPath(workDir, sessionId);
    return fs.existsSync(transcriptFile) ? parseJsonLines(fs.readFileSync(transcriptFile, 'utf8')) : [];
  });
}

/** A request prompt as the transcript holds it: the request header, behind the preamble when the session just started. */
function checkIsRequestPrompt(text: string): boolean {
  return text.startsWith('[Request ') || (text.startsWith('[Jira issue context]') && text.includes('\n\n[Request '));
}

/** The newest request prompt in the conversation's transcript — the text the agent really read. */
function getLastPrompt(issueKey: string): string {
  const prompt = readTranscriptLines(issueKey).filter((line) => line.type === 'user').map(getUserLineText).filter(checkIsRequestPrompt).at(-1);
  assert.ok(prompt, `${issueKey}: its transcript holds a request prompt`);
  return prompt;
}

/** Collect the `system/init` frames of every live issue session (see `seenInitsByProcess`); called by each wait's poll. */
function recordSessionInits(): void {
  for (const issueKey of issueKeys.values()) {
    const { pidFile } = getSessionPaths(issueKey);
    if (!fs.existsSync(pidFile)) continue;
    const inits = readStreamLines(issueKey).filter((line) => line.type === 'system' && line.subtype === 'init');
    if (inits.length > 0) seenInitsByProcess.set(`${issueKey}:${fs.readFileSync(pidFile, 'utf8').trim()}`, { issueKey, inits });
  }
}

function getSeenInits(issueKey: string): StreamLine[] {
  return [...seenInitsByProcess.values()].filter((entry) => entry.issueKey === issueKey).flatMap((entry) => entry.inits);
}

/** @name TurnUsage @description One `[ClaudeJson] usage` line of an issue's conversation (L-D11), in token counts. */
interface TurnUsage {
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
}

/** The usage lines charness logged for an issue's conversation so far, oldest first — one per turn, the compaction turn included. */
function getUsageRecords(issueKey: string): TurnUsage[] {
  const linePrefix = `${claudeJsonStreamUsageLogPrefix}${keyToString(makeJiraKey(issueKey))}: `;
  return charnessOutput.split('\n').filter((line) => line.startsWith(linePrefix)).map((line) => {
    const match = /input=(\d+) cacheRead=(\d+) cacheWrite=(\d+) output=(\d+)/.exec(line.slice(linePrefix.length));
    if (!match) throw new Error(`a usage line of ${issueKey} has an unexpected shape: ${line}`);
    return { input: Number(match[1]), cacheRead: Number(match[2]), cacheWrite: Number(match[3]), output: Number(match[4]) };
  });
}

function formatUsage(usage: TurnUsage): string {
  return `input=${usage.input} cacheRead=${usage.cacheRead} cacheWrite=${usage.cacheWrite} output=${usage.output}`;
}

/**
 * The usage lines of an issue's conversation once at least `count` are there: an answer lands through the
 * MCP before the turn's own `result` frame is tailed, so a line of the turn just answered is waited for.
 */
async function waitForUsageRecords(issueKey: string, count: number): Promise<TurnUsage[]> {
  await waitFor(`${count} usage line(s) of ${issueKey}`, answerTimeoutMs, () => getUsageRecords(issueKey).length >= count);
  return getUsageRecords(issueKey);
}

/** @name LoggedCompaction @description The context sizes (tokens) a compaction of the issue's conversation logged. */
interface LoggedCompaction {
  preTokens: number;
  postTokens: number;
}

/** Every compaction charness logged for the issue's conversation, oldest first. */
function getCompactions(issueKey: string): LoggedCompaction[] {
  const linePrefix = `[ClaudeJson] compacted ${keyToString(makeJiraKey(issueKey))} (`;
  return charnessOutput.split('\n').filter((line) => line.startsWith(linePrefix)).map((line) => {
    const match = /^pre=(\d+) post=(\d+)\)/.exec(line.slice(linePrefix.length));
    if (!match) throw new Error(`a compaction line of ${issueKey} has no counts: ${line}`);
    return { preTokens: Number(match[1]), postTokens: Number(match[2]) };
  });
}

/** How many times the bot logged the given line for the issue's conversation (`<prefix> <key><suffix>`). */
function countConversationLogLines(issueKey: string, prefix: string, suffix: string): number {
  const text = `${prefix} ${keyToString(makeJiraKey(issueKey))}${suffix}`;
  return charnessOutput.split('\n').filter((line) => line.startsWith(text)).length;
}

function countIdleStops(issueKey: string): number {
  return countConversationLogLines(issueKey, '[compact-on-idle]', ' process stopped; the session sleeps');
}

function countSleepingResumes(issueKey: string): number {
  return countConversationLogLines(issueKey, '[ensure] resumed the sleeping session of', '');
}

/** Rewrite the instance's jira.json adapter for the sessions started from the next boot; the original text is kept for the restore. */
function switchJiraConfigAdapter(adapter: JiraAdapterName): void {
  const configPath = getJiraConfigPath(dataDir);
  if (jiraConfigOriginalText === null) jiraConfigOriginalText = fs.readFileSync(configPath, 'utf8');
  const parsed: object = JSON.parse(jiraConfigOriginalText);
  fs.writeFileSync(configPath, `${JSON.stringify({ ...parsed, adapter }, null, 2)}\n`);
}

function restoreJiraConfigSync(): void {
  if (jiraConfigOriginalText === null) return;
  fs.writeFileSync(getJiraConfigPath(dataDir), jiraConfigOriginalText);
  jiraConfigOriginalText = null;
}

function getAgentPid(issueKey: string): number | null {
  const { pidFile } = getSessionPaths(issueKey);
  if (!fs.existsSync(pidFile)) return null;
  const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  return Number.isInteger(pid) && pid > 0 && fs.existsSync(`/proc/${pid}`) ? pid : null;
}

interface ClosedRequestLine {
  id: string;
  conversationKey: string;
  closeReason: string;
  supersededBy?: string;
  origin?: { kind: string; attributes: Record<string, string> };
}

function getClosedRequests(issueKey: string): ClosedRequestLine[] {
  const historyPath = path.join(dataDir, 'requests.jsonl');
  if (!fs.existsSync(historyPath)) return [];
  const conversationKey = keyToString(makeJiraKey(issueKey));
  return fs.readFileSync(historyPath, 'utf8').split('\n').filter(Boolean)
    .map((line): ClosedRequestLine => JSON.parse(line))
    .filter((record) => record.conversationKey === conversationKey);
}

function getAiComments(state: LiveIssueState): LiveComment[] {
  return state.comments.filter((comment) => comment.authorAccountId === config.accountId);
}

/** Wait until the issue holds an AI comment matching `predicate` — for a mention request, where nothing is handed back. */
async function waitForAnswer(issueKey: string, timeoutMs: number, predicate: (comments: LiveComment[]) => boolean): Promise<LiveIssueState> {
  let state: LiveIssueState | null = null;
  await waitFor(`${issueKey} answered`, timeoutMs, async () => {
    state = await getRequester().getIssueState(issueKey);
    return predicate(getAiComments(state));
  });
  if (!state) throw new Error('unreachable');
  return state;
}

/** Wait until the issue holds an AI comment matching `predicate` and is handed back to the requester. */
async function waitForHandBack(issueKey: string, timeoutMs: number, predicate: (comments: LiveComment[]) => boolean): Promise<LiveIssueState> {
  let state: LiveIssueState | null = null;
  await waitFor(`${issueKey} answered and handed back`, timeoutMs, async () => {
    state = await getRequester().getIssueState(issueKey);
    return state.assigneeAccountId === getRequester().accountId && predicate(getAiComments(state));
  });
  if (!state) throw new Error('unreachable');
  return state;
}

function adfOf(content: AdfDocument['content']): AdfDocument {
  return { type: 'doc', version: 1, content };
}

/** R19: post one comment of the given size through the AI account; what Jira said. */
async function probeCommentSize(issueKey: string, body: AdfDocument): Promise<string> {
  try {
    const result = await aiClient.addComment(issueKey, body);
    return result.outcome === 'created' ? `accepted (comment ${result.id})` : `unknown (${result.reason})`;
  } catch (error) {
    return `refused (${error instanceof Error ? error.message : String(error)})`;
  }
}

describe('Jira connector live run (J8)', { skip: liveEnvFile ? false : 'set JIRA_LIVE_ENV_FILE (and JIRA_LIVE_SITE, JIRA_LIVE_REQUESTER_STORAGE_STATE) to run', timeout: flowTimeoutMs }, () => {
  before(async () => {
    if (!liveEnvFile || !path.isAbsolute(liveEnvFile)) throw new Error('JIRA_LIVE_ENV_FILE must be an absolute path');
    if (!liveSite) throw new Error('JIRA_LIVE_SITE must name the site host the instance is configured for');
    if (!requesterStorageState) throw new Error('JIRA_LIVE_REQUESTER_STORAGE_STATE must point at the requester\'s stored browser login');
    if (!fs.existsSync(cliPath)) throw new Error('Built CLI is missing. Run `yarn build` first.');
    instanceEnv = parseEnvFile(fs.readFileSync(liveEnvFile));
    for (const name of requiredInstanceEnvNames) {
      if (!instanceEnv[name]) throw new Error(`the instance env file does not set ${name}`);
    }
    dataDir = instanceEnv.DATA_DIR;
    socketPath = path.join(instanceEnv.TMUX_TMPDIR, `tmux-${process.getuid?.() ?? 0}`, instanceEnv.TMUX_SOCKET_NAME);
    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);
    const runId = `live-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    fs.mkdirSync(path.join(dataDir, 'live-runs'), { recursive: true, mode: 0o700 });
    runLogPath = path.join(dataDir, 'live-runs', `${runId}.log`);

    const parsedConfig: object = JSON.parse(fs.readFileSync(getJiraConfigPath(dataDir), 'utf8'));
    const validated = validateJiraConfig(expandFromInstanceEnv(parsedConfig), { workRoot: instanceEnv.WORK_ROOT, openCodeUrl: instanceEnv.OPENCODE_URL });
    if (!validated.ok) throw new Error(`jira.json is invalid: ${validated.errors.join('; ')}`);
    config = validated.config;
    // Nothing of this test's own may reach a host other than the configured site.
    if (config.site !== liveSite || config.baseUrl !== `https://${liveSite}`) throw new Error('jira.json does not name JIRA_LIVE_SITE');
    if (config.projects.size !== 1) throw new Error('the live run expects exactly one allowlisted project');
    [projectKey] = [...config.projects.keys()];
    aiClient = createJiraClient({ baseUrl: config.baseUrl, email: config.email, apiToken: config.apiToken });
    report(`run ${runId}: project ${projectKey}, poll every ${config.pollIntervalMs / 1000} s, model ${config.model}, effort ${config.effort}`);
  });

  after(async () => {
    // A graceful stop first (the normal end); the synchronous sweep is the same one a signal or a crash runs.
    await stopCharness();
    removeInstanceSync();
    if (requester) {
      // Left in place as test data, finished so that nothing about them matches a trigger any more.
      for (const issueKey of issueKeys.values()) {
        try {
          if (!(await requester.getIssueState(issueKey)).isDone) await requester.moveToDone(issueKey);
        } catch (error) {
          report(`${issueKey} not moved to a finished status: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (mediaIssueKey) {
        try {
          if (!(await requester.getIssueState(mediaIssueKey)).isDone) await requester.moveToDone(mediaIssueKey);
        } catch (error) {
          report(`${mediaIssueKey} not moved to a finished status: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      await requester.close();
    }
    report(`issues of this run: ${[...issueKeys].map(([scenario, issueKey]) => `${scenario}=${issueKey}`).join(', ')}`);
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
  });

  it('pre-flight: the instance env file, jira.json, the AI token, tmux and ports', async () => {
    const envNames = Object.keys(instanceEnv);
    assert.equal(instanceEnv.CONNECTORS, 'jira', 'Jira-only');
    assert.ok(!envNames.includes(telegramTokenEnvName), 'no bot token');
    assert.deepEqual(envNames.filter((name) => name.startsWith(atlassianEnvPrefix)), [], 'no Atlassian variables');
    assert.notEqual(instanceEnv.TMUX_SOCKET_NAME, 'default', 'a private tmux server');
    const agentIdleMinutes = Number(instanceEnv[agentIdleMinutesEnvName]);
    assert.ok(agentIdleMinutes > 0 && agentIdleMinutes <= agentIdleMinutesMax, `${agentIdleMinutesEnvName} is a few minutes (got ${instanceEnv[agentIdleMinutesEnvName]})`);
    if (longIdleMinutes !== null) assert.ok(longIdleMinutes > agentIdleMinutes, 'the long idle wait lies beyond the idle mark');
    report(`idle mark ${agentIdleMinutes} min; long idle wait ${longIdleMinutes === null ? 'skipped' : `${longIdleMinutes} min`}`);
    assert.ok(path.isAbsolute(instanceEnv.TMUX_TMPDIR) && !instanceEnv.TMUX_TMPDIR.startsWith(os.tmpdir()), 'TMUX_TMPDIR is a folder of the instance\'s own');

    assert.equal((await aiClient.getMyself()).accountId, config.accountId, 'the API token belongs to the configured AI account');
    requester = await JiraLiveRequester.open(liveSite ?? '', requesterStorageState ?? '');
    assert.notEqual(requester.accountId, config.accountId, 'the requester is another account than the AI');

    defaultTmuxSessionsBefore = listTmuxSessions([]);
    report(`default tmux server before: ${defaultTmuxSessionsBefore === null ? 'not running' : `${defaultTmuxSessionsBefore.length} session(s)`}`);
    // A leftover of a crashed run is the instance's own; nothing else is ever killed.
    killInstanceTmuxServer();
    assert.equal(listTmuxSessions(['-S', socketPath]), null, 'the private tmux server is not running yet');
    for (const port of getInstancePorts()) assert.ok(await checkIsPortFree(port), `port ${port} is free`);
  });

  it('boots Jira-only with nothing but run-isolated.sh\'s variables; the poll\'s JQL names only the allowlisted project', async () => {
    await startCharness();
    const envNames = charness?.pid === undefined ? null : getProcessEnvNames(charness.pid);
    assert.ok(envNames, 'the instance\'s environment was read');
    assert.deepEqual([...envNames].sort(), [...isolatedLaunchEnvNames].sort());
    assert.deepEqual(getPollJqlProjectKeys(charnessOutput), [[projectKey]]);
    report(`poll JQL projects: ${JSON.stringify(getPollJqlProjectKeys(charnessOutput))}`);
  });

  it('the requester assigns five issues to the AI: a request each, none for the self-assigned and the probe issue yet', async () => {
    const runMarker = path.basename(runLogPath, '.log');
    for (const scenario of [...sessionScenarios, 'self', 'probe'] as const) {
      const text = scenario === 'self' || scenario === 'probe' ? scenarioTexts.idle : scenarioTexts[scenario];
      issueKeys.set(scenario, await getRequester().createIssue(projectKey, `[charness ${runMarker}] ${scenario}`, text));
    }
    report(`created: ${[...issueKeys].map(([scenario, issueKey]) => `${scenario}=${issueKey}`).join(', ')}`);
    for (const scenario of answeredScenarios) await getRequester().assignIssue(getIssueKey(scenario), config.accountId);

    const answeredKeys = answeredScenarios.map(getIssueKey);
    await waitFor('a request for every assigned issue', answerTimeoutMs, () => {
      const decisions = getPolledDecisions(charnessOutput);
      return answeredKeys.every((issueKey) => decisions.some((entry) => entry.issueKey === issueKey && entry.decision === 'request'));
    });
    const requestKeys = getPolledDecisions(charnessOutput).filter((entry) => entry.decision === 'request').map((entry) => entry.issueKey);
    assert.deepEqual([...requestKeys].sort(), [...answeredKeys].sort(), 'one request each, none for the self-assigned and the probe issue');
  });

  it('the agents and the private tmux server hold no instance variable (R32)', async () => {
    const instanceEnvNames = Object.keys(instanceEnv);
    await waitFor('an agent process for every request', answerTimeoutMs, () => answeredScenarios.every((scenario) => getAgentPid(getIssueKey(scenario)) !== null));
    for (const scenario of answeredScenarios) {
      const pid = getAgentPid(getIssueKey(scenario));
      const envNames = pid === null ? null : getProcessEnvNames(pid);
      assert.ok(envNames, `${scenario}: the agent's environment was read`);
      assert.deepEqual(envNames.filter((name) => instanceEnvNames.includes(name)), [], `${scenario}: no instance variable`);
      assert.deepEqual(getForeignAgentEnvNames(envNames), [], `${scenario}: nothing but the agent allowlist`);
      report(`${scenario} agent env: ${[...envNames].sort().join(' ')}`);
    }
    const serverEnvironment = spawnSync('tmux', ['-S', socketPath, 'show-environment', '-g'], { encoding: 'utf8', env: getTmuxClientEnv() });
    assert.equal(serverEnvironment.status, 0, 'the private server answered');
    const serverEnvNames = serverEnvironment.stdout.split('\n').filter(Boolean).map((line) => line.replace(/^-/, '').split('=')[0]);
    assert.deepEqual(serverEnvNames.filter((name) => instanceEnvNames.includes(name) && name !== 'TMUX_TMPDIR'), [], 'the server started clean');
    report(`private tmux server env: ${[...serverEnvNames].sort().join(' ')}`);
  });

  it('kills the agent of the long task mid-turn', async () => {
    const issueKey = getIssueKey('killed');
    await waitFor('the killed scenario\'s agent waiting in a shell command', answerTimeoutMs, () =>
      getStartedCommands(issueKey).some((command) => command.includes(waitCommandMarker)));
    const pid = getAgentPid(issueKey);
    assert.ok(pid, 'the agent is running');
    assert.ok(fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('claude'), 'the pid is the agent');
    // A progress note may already be there; the final answer must not.
    assert.ok(!getAiComments(await getRequester().getIssueState(issueKey)).some((comment) => /SLEPT/.test(comment.text)), 'not answered yet');
    process.kill(pid, 'SIGKILL');
    report(`killed the agent of ${issueKey} (pid ${pid}) mid-turn`);
  });

  it('final: the answer is a comment by the AI, the issue goes back to the requester, the request closes `final`', async () => {
    const issueKey = getIssueKey('final');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.some((comment) => sha256HexRe.test(comment.text.trim())));
    assert.equal(getAiComments(state).length, 1, 'one comment');
    committedDigests.set('final', getAiComments(state)[0].text.trim());
    await waitFor('the request in the closed history', answerTimeoutMs, () => getClosedRequests(issueKey).length > 0);
    assert.deepEqual(getClosedRequests(issueKey).map((record) => record.closeReason), ['final']);
    report(`final ${issueKey}: comment ${getAiComments(state)[0].id} "${getAiComments(state)[0].text}"`);
  });

  it('the AI assigns an issue to itself: a request like any other — answered by a comment and handed back to its reporter, the requester, not to the AI', async () => {
    // Only now: the five answered scenarios hold a task-agent slot each (the default cap is five) and `final` has just freed
    // its own, so the self hand-over starts at once instead of queuing — and never queues a scenario that asserts one comment.
    await aiClient.assignIssue(getIssueKey('self'), config.accountId);
    const issueKey = getIssueKey('self');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length > 0);
    assert.equal(state.assigneeAccountId, getRequester().accountId, 'handed back to the reporter');
    assert.ok(getPolledDecisions(charnessOutput).some((entry) => entry.issueKey === issueKey && entry.decision === 'request'), 'its own request');
    report(`self ${issueKey}: ${getAiComments(state).length} comment(s)`);
  });

  it('progress: the progress note is a comment and the issue stays with the AI; the final answer then hands it back', async () => {
    const issueKey = getIssueKey('progress');
    let assigneeAtProgress: string | null = null;
    await waitFor('the progress comment', answerTimeoutMs, async () => {
      const state = await getRequester().getIssueState(issueKey);
      const comments = getAiComments(state);
      if (!comments.some((comment) => /STARTED/.test(comment.text))) return false;
      assigneeAtProgress = state.assigneeAccountId;
      // The agent sleeps 45 s after the note, so the final answer cannot have landed yet.
      assert.ok(!comments.some((comment) => /FINISHED/.test(comment.text)), 'read while the agent still works');
      return true;
    });
    assert.equal(assigneeAtProgress, config.accountId, 'the issue stays with the AI after a progress note');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.some((comment) => /FINISHED/.test(comment.text)));
    report(`progress ${issueKey}: ${getAiComments(state).map((comment) => `${comment.id} "${comment.text}"`).join(', ')}`);
  });

  /**
   * R34, in Claude Code's timing: the requester hands the issue over again while the agent waits in its
   * shell command, so the second prompt is queued and read only after the first request was answered in
   * full. `extraAsk` is the comment the requester adds before the second hand-over (`null`: nothing new).
   * Returns the AI's comments once the second answer landed and the issue is back with the requester.
   */
  async function runRepeatVariant(scenario: 'repeatAdd' | 'repeatSame', extraAsk: string | null): Promise<LiveComment[]> {
    const issueKey = getIssueKey(scenario);
    const firstToken = repeatTokens[scenario];
    await getRequester().assignIssue(issueKey, config.accountId);
    await waitFor(`${scenario}: the first request's progress note`, answerTimeoutMs, async () =>
      getAiComments(await getRequester().getIssueState(issueKey)).some((comment) => /TAKEN/.test(comment.text)));
    // The agent now waits in its shell command: the requester takes the issue back and hands it over again, as one does in Jira.
    if (extraAsk !== null) await getRequester().addComment(issueKey, extraAsk);
    await getRequester().assignIssue(issueKey, getRequester().accountId);
    await getRequester().assignIssue(issueKey, config.accountId);
    await waitFor(`${scenario}: the first request superseded in the closed history`, answerTimeoutMs, () =>
      getClosedRequests(issueKey).some((record) => record.closeReason === 'superseded'));
    const commentsAtHandOver = getAiComments(await getRequester().getIssueState(issueKey));
    assert.ok(!commentsAtHandOver.some((comment) => comment.text.includes(firstToken)), `${scenario}: the second hand-over landed while the agent still worked on the first`);

    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length >= 3);
    await waitFor(`${scenario}: the second request in the closed history`, answerTimeoutMs, () => getClosedRequests(issueKey).length >= 2);
    const [superseded, final] = getClosedRequests(issueKey);
    assert.deepEqual(getClosedRequests(issueKey).map((record) => record.closeReason), ['superseded', 'final'], `${scenario}: the first replaced, the second answered`);
    assert.equal(superseded.supersededBy, final.id, `${scenario}: the history names the request that replaced it`);
    const secondPrompt = getUserTurnTexts(issueKey).find((text) => text.includes(`[Request ${final.id}`));
    assert.ok(secondPrompt, `${scenario}: the second request reached the agent`);
    assert.ok(secondPrompt.includes(buildSupersededRequestsLine([superseded.id])), `${scenario}: its header names the replaced request`);
    const comments = getAiComments(state);
    report(`R34 ${scenario} ${issueKey}: ${superseded.id} superseded by ${final.id}; comments ${comments.map((comment) => `${comment.id} "${comment.text}"`).join(', ')}`);
    const [progressComment, firstAnswer, secondAnswer, ...rest] = comments;
    assert.match(progressComment.text, /TAKEN/);
    assert.ok(firstAnswer.text.includes(firstToken), `${scenario}: the first request was answered in full (${firstToken})`);
    assert.ok(secondAnswer, `${scenario}: the second request got its own answer`);
    assert.deepEqual(rest, [], `${scenario}: no further answer`);
    // Not a redo: the second turn neither took the task up again (a second TAKEN) nor ran its 90 s wait.
    // Exactly the progress note's text: the pointer answer may quote it ("I already sent … TAKEN").
    assert.equal(comments.filter((comment) => comment.text.trim() === 'TAKEN').length, 1, `${scenario}: the task was taken up once`);
    assert.deepEqual(getStartedCommands(issueKey, final.id).filter((command) => command.includes(waitCommandMarker)), [], `${scenario}: the second turn did not run the task's wait again`);
    return comments;
  }

  it('R34, a new ask: the second hand-over adds a comment; the first request is answered in full, the second answer covers only the new ask', async () => {
    const extraAsk = `Additionally, reply with a final answer whose text is exactly: ${repeatTokens.extraAsk}`;
    const [, , secondAnswer] = await runRepeatVariant('repeatAdd', extraAsk);
    assert.ok(secondAnswer.text.includes(repeatTokens.extraAsk), 'the second answer carries the new ask\'s token');
    assert.ok(!secondAnswer.text.includes(repeatTokens.repeatAdd), 'the second answer does not repeat the first deliverable');
  });

  it('R34, nothing new: the second hand-over adds nothing; the first request is answered in full, the second answer is a short pointer', async () => {
    const [, , secondAnswer] = await runRepeatVariant('repeatSame', null);
    assert.ok(secondAnswer.text.length <= pointerAnswerMaxChars, `the second answer is a pointer, not a redo (${secondAnswer.text.length} chars)`);
  });

  it('long answer: its comments arrive in order, each within both size counts; the count Jira enforces is probed (R19)', async () => {
    const issueKey = getIssueKey('long');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length > 0);
    const comments = getAiComments(state);
    const itemNumbers = comments.flatMap((comment) => [...comment.text.matchAll(/item (\d+)/g)].map((match) => Number(match[1])));
    assert.deepEqual(itemNumbers, Array.from({ length: longAnswerItemCount }, (_, index) => index + 1), 'every item once, in order, across the comments');
    // The ADF Jira returns carries attributes of its own, so only the text is compared against charness's cap.
    for (const comment of comments) assert.ok(comment.text.length <= jiraCommentMarkdownMaxChars, `comment ${comment.id} fits`);
    report(`long ${issueKey}: ${comments.length} comment(s); text/ADF lengths (charness caps each piece at ${jiraCommentMarkdownMaxChars} / ${jiraCommentAdfMaxChars}) ${comments.map((comment) => `${comment.text.length}/${comment.adfLength}`).join(', ')}`);

    const probeKey = getIssueKey('probe');
    const listItems = Array.from({ length: probeListItemCount }, (_, index) => ({
      type: 'listItem',
      content: [{ type: 'paragraph', content: [{ type: 'text', text: `p${index + 1}` }] }],
    }));
    const smallTextBigAdf = adfOf([{ type: 'bulletList', content: listItems }]);
    const bigText = adfOf([{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(probeLongTextChars) }] }]);
    const smallTextBigAdfLength = JSON.stringify(smallTextBigAdf).length;
    assert.ok(smallTextBigAdfLength > jiraCommentLimitChars, 'the list probe\'s ADF is over the limit');
    const listOutcome = await probeCommentSize(probeKey, smallTextBigAdf);
    const textOutcome = await probeCommentSize(probeKey, bigText);
    report(`R19 probe on ${probeKey}: text ~${probeListItemCount * 5} chars, ADF ${smallTextBigAdfLength} chars → ${listOutcome}`);
    report(`R19 probe on ${probeKey}: text ${probeLongTextChars} chars, ADF ${JSON.stringify(bigText).length} chars → ${textOutcome}`);
    assert.ok(textOutcome.startsWith('refused'), 'a body over the limit by its text is refused');
  });

  it('question: a question comment hands the issue back, closed `question`', async () => {
    const issueKey = getIssueKey('question');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length > 0);
    assert.equal(getAiComments(state).length, 1);
    await waitFor('the request in the closed history', answerTimeoutMs, () => getClosedRequests(issueKey).length > 0);
    assert.deepEqual(getClosedRequests(issueKey).map((record) => record.closeReason), ['question']);
    report(`question ${issueKey}: comment ${getAiComments(state)[0].id} "${getAiComments(state)[0].text}"`);
  });

  /** The idle window of the instance plus the margin for the compaction turn and the stop. */
  function getIdleStopTimeoutMs(): number {
    return Number(instanceEnv[agentIdleMinutesEnvName]) * 60 * 1000 + idleStopMarginMs;
  }

  /** See `resumedTurnCacheWriteMaxShare`. */
  function assertResumedTurnWroteLittle(label: string, firstTurn: TurnUsage, resumedTurn: TurnUsage): void {
    assert.ok(resumedTurn.cacheWrite <= resumedTurnCacheWriteMaxShare * firstTurn.cacheWrite,
      `${label}: the resumed process wrote a small fraction of the first one's cache (first ${formatUsage(firstTurn)}; resumed ${formatUsage(resumedTurn)})`);
  }

  /** The digest the scenario's first answer posted: the commitment its recall is checked against. */
  function getCommittedDigest(scenario: 'final' | 'perTurn'): string {
    const digest = committedDigests.get(scenario);
    assert.ok(digest, `${scenario}: its first answer posted a digest`);
    return digest;
  }

  /** Did the answer reveal the word whose digest the scenario's first answer posted? */
  function checkRevealsCommittedWord(scenario: 'final' | 'perTurn', answerText: string | undefined): boolean {
    return answerText !== undefined && getSha256Hex(answerText.trim()) === getCommittedDigest(scenario);
  }

  /**
   * Hand the issue over asking for the secret word. Asserts the premise first — nothing written on the issue
   * (description, comments) is the word — so a matching answer cannot have come from any prompt.
   */
  async function handOverWithRecallAsk(scenario: 'final' | 'perTurn'): Promise<void> {
    const issueKey = getIssueKey(scenario);
    await getRequester().addComment(issueKey, recallAskText);
    const texts = [scenarioTexts[scenario], ...(await getRequester().getIssueState(issueKey)).comments.map((comment) => comment.text)];
    assert.ok(texts.every((text) => text.split(/\s+/).every((word) => !checkRevealsCommittedWord(scenario, word))), `${issueKey}: the secret word is written nowhere on the issue`);
    await getRequester().assignIssue(issueKey, config.accountId);
  }

  /**
   * Remove the AI's own comments that reveal the committed word. A fresh session's prompt carries the whole issue,
   * its comments too: the word the agent revealed in an earlier answer would be read from there and the decoy could
   * not tell a recall from a read. The AI account's own credentials, on the configured site, its own comment only.
   */
  async function deleteRevealingAiComments(scenario: 'final' | 'perTurn'): Promise<void> {
    const issueKey = getIssueKey(scenario);
    const revealing = getAiComments(await getRequester().getIssueState(issueKey)).filter((comment) => checkRevealsCommittedWord(scenario, comment.text));
    assert.ok(revealing.length > 0, `${issueKey}: the premise — an earlier answer revealed the word on the issue`);
    for (const comment of revealing) {
      const response = await fetch(`${config.baseUrl}/rest/api/3/issue/${issueKey}/comment/${comment.id}`, {
        method: 'DELETE',
        headers: { Authorization: `Basic ${Buffer.from(`${config.email}:${config.apiToken}`).toString('base64')}` },
        signal: AbortSignal.timeout(restRequestTimeoutMs),
      });
      assert.equal(response.status, noContentStatus, `${issueKey}: the AI's comment ${comment.id} was deleted`);
    }
    report(`decoy ${issueKey}: ${revealing.length} comment(s) revealing the word removed before the fresh session`);
  }

  /** Release the issue's stored session id through the repo's own state store — charness must be stopped. */
  async function releaseStoredSession(issueKey: string): Promise<void> {
    if (charness !== null) throw new Error('the stored session is released only while charness is stopped');
    const store = new StateStore(dataDir, { saveDebounceMs: 0 });
    await store.init();
    await store.clearAgentSessionIds(makeJiraKey(issueKey));
    await store.flush();
  }

  it('lifecycle (L6 step 1): the answered issue idles — compacted in its own process, then the process stopped; both turns\' counts are logged', async () => {
    const issueKey = getIssueKey('final');
    const [answerUsage] = await waitForUsageRecords(issueKey, 1);
    await waitFor(`${issueKey}'s process stopped at the idle mark`, getIdleStopTimeoutMs(), () => countIdleStops(issueKey) === 1);
    assert.equal(getAgentPid(issueKey), null, 'no process for the sleeping conversation');
    assert.equal(countConversationLogLines(issueKey, '[ClaudeJson] session', ' exited unexpectedly'), 0, 'an idle stop is not an unexpected exit');
    const [compaction] = getCompactions(issueKey);
    assert.ok(compaction, 'the compaction logged its context sizes');
    assert.ok(compaction.postTokens < compaction.preTokens, `the context shrank (pre=${compaction.preTokens} post=${compaction.postTokens})`);
    // The compaction turn's counts come from the result's `modelUsage` (its `usage` is all zero on live Claude
    // Code): the summary call read the context from the cache. A measurement for the plan's table, reported.
    const [, compactionUsage] = await waitForUsageRecords(issueKey, 2);
    assert.ok(compactionUsage.cacheRead > 0, `the compaction turn's counts were read (${formatUsage(compactionUsage)})`);
    report(`L6/1 idle ${issueKey}: answer turn ${formatUsage(answerUsage)}; compaction pre=${compaction.preTokens} post=${compaction.postTokens}, its turn ${formatUsage(compactionUsage)}; process stopped`);
  });

  it('lifecycle (L6 step 1): the next hand-over resumes the sleeping conversation in a new process; the answer reveals the secret word only the earlier context holds', async () => {
    const issueKey = getIssueKey('final');
    await handOverWithRecallAsk('final');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length >= 2);
    const recalled = getAiComments(state).at(-1);
    assert.ok(recalled && checkRevealsCommittedWord('final', recalled.text), `the resumed answer reveals the word of the posted digest (got "${recalled?.text}")`);
    assert.equal(countSleepingResumes(issueKey), 1, 'the hand-over resumed the sleeping session');
    assert.equal(countConversationLogLines(issueKey, '[ClaudeJson] spawn', ' session='), 2, 'a second process');
    assert.ok(charnessOutput.split('\n').some((line) => line.startsWith(`[ClaudeJson] spawn ${keyToString(makeJiraKey(issueKey))} session=`) && line.includes(' resume=true ')), 'the second process resumed the conversation');
    await waitFor('the second request in the closed history', answerTimeoutMs, () => getClosedRequests(issueKey).length >= 2);
    assert.deepEqual(getClosedRequests(issueKey).map((record) => record.closeReason), ['final', 'final']);
    // A measurement, not a cache proof: after a compaction the resumed process rewrites the compacted prefix.
    const usages = await waitForUsageRecords(issueKey, 3);
    report(`L6/1 resume ${issueKey}: comment ${recalled.id} "${recalled.text}"; resumed turn ${formatUsage(usages[2])}`);
  });

  it('a restart opens no request again', async () => {
    const commentsBefore = new Map<string, number>();
    for (const issueKey of issueKeys.values()) commentsBefore.set(issueKey, (await getRequester().getIssueState(issueKey)).comments.length);
    await stopCharness();
    // From this boot, NEW Jira sessions run per turn (L6 step 2); the adopted and sleeping ones keep their lifecycle.
    switchJiraConfigAdapter(claudePerTurnAdapterName);
    const outputStart = await startCharness();
    await new Promise((resolve) => setTimeout(resolve, restartPollIntervals * config.pollIntervalMs));
    const decisionsAfterRestart = getPolledDecisions(charnessOutput.slice(outputStart));
    assert.deepEqual(decisionsAfterRestart.filter((entry) => entry.decision === 'request'), [], 'no poll opened a request again');
    for (const [issueKey, count] of commentsBefore) {
      if (issueKey === getIssueKey('killed')) continue; // its answer may legitimately land now
      assert.equal((await getRequester().getIssueState(issueKey)).comments.length, count, `${issueKey}: no comment posted again`);
    }
    report(`restart: decisions after it ${JSON.stringify(decisionsAfterRestart)}`);
  });

  it('question, continued: the requester\'s reply and re-assignment bring a final answer that uses it', async () => {
    const issueKey = getIssueKey('question');
    await getRequester().addComment(issueKey, questionReply);
    await getRequester().assignIssue(issueKey, config.accountId);
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length >= 2);
    const finalComment = getAiComments(state).at(-1);
    assert.ok(finalComment && finalComment.text.includes(questionReply.toUpperCase()), 'the final answer uses the reply');
    await waitFor('the second request in the closed history', answerTimeoutMs, () => getClosedRequests(issueKey).length >= 2);
    assert.deepEqual(getClosedRequests(issueKey).map((record) => record.closeReason), ['question', 'final']);
    report(`question ${issueKey} continued: comment ${finalComment.id} "${finalComment.text}"`);
  });

  it('killed: the request is still answered after the agent was killed', async () => {
    const issueKey = getIssueKey('killed');
    const state = await waitForHandBack(issueKey, killedAnswerTimeoutMs, (comments) => comments.some((comment) => /SLEPT/.test(comment.text)));
    assert.deepEqual(getClosedRequests(issueKey).map((record) => record.closeReason), ['final']);
    const initCount = readStreamLines(issueKey).filter((line) => line.type === 'system' && line.subtype === 'init').length;
    report(`killed ${issueKey}: comment(s) ${getAiComments(state).map((comment) => `${comment.id} "${comment.text}"`).join(', ')}; ${initCount} session init(s)`);
  });

  it('lifecycle (L6 step 2): per-turn — the process is gone right after the answer; a hand-over a minute later resumes the conversation in a new process that finds the first one\'s context in the cache', async () => {
    const issueKey = getIssueKey('perTurn');
    await getRequester().assignIssue(issueKey, config.accountId);
    const firstState = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.some((comment) => sha256HexRe.test(comment.text.trim())));
    assert.equal(getAiComments(firstState).length, 1, 'one answer');
    committedDigests.set('perTurn', getAiComments(firstState)[0].text.trim());
    await waitFor(`${issueKey}'s process stopped right after its turn`, perTurnStopTimeoutMs, () => countIdleStops(issueKey) === 1);
    assert.equal(getAgentPid(issueKey), null, 'no process between the turns');
    assert.equal(countConversationLogLines(issueKey, '[ClaudeJson] session', ' exited unexpectedly'), 0, 'a per-turn stop is not an unexpected exit');
    const [firstUsage] = await waitForUsageRecords(issueKey, 1);

    await new Promise((resolve) => setTimeout(resolve, perTurnHandOverGapMs));
    await handOverWithRecallAsk('perTurn');
    const secondState = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length >= 2);
    const recalled = getAiComments(secondState).at(-1);
    assert.ok(recalled && checkRevealsCommittedWord('perTurn', recalled.text), `the second process reveals the word of the first one's digest (got "${recalled?.text}")`);
    assert.equal(countSleepingResumes(issueKey), 1, 'the hand-over resumed the sleeping session');
    await waitFor(`${issueKey}'s second process stopped too`, perTurnStopTimeoutMs, () => countIdleStops(issueKey) === 2);
    assert.equal(getAgentPid(issueKey), null, 'no process after the second turn either');
    const usages = await waitForUsageRecords(issueKey, 2);
    assertResumedTurnWroteLittle('L6/2', firstUsage, usages[1]);
    report(`L6/2 per-turn ${issueKey}: turn 1 ${formatUsage(firstUsage)}; turn 2 (new process, ${perTurnHandOverGapMs / 1000} s later) ${formatUsage(usages[1])}; comments ${getAiComments(secondState).map((comment) => `${comment.id} "${comment.text}"`).join(', ')}`);
  });

  it('lifecycle (L6 step 5): the sleeping per-turn session is compacted at the idle mark; a resume long after it still reveals the secret word', { skip: longIdleMinutes === null ? `set ${longIdleMinutesEnvName} to run` : false }, async () => {
    const issueKey = getIssueKey('perTurn');
    await waitFor(`${issueKey}'s sleeping session compacted at the idle mark`, getIdleStopTimeoutMs(), () => getCompactions(issueKey).length === 1 && countIdleStops(issueKey) === 3);
    assert.equal(countConversationLogLines(issueKey, '[compact-on-idle]', ' sleeping per-turn session resumed for its compaction'), 1, 'the compaction resumed the sleeping session (L-D7)');
    const compactedAt = Date.now();
    const usagesAtCompaction = await waitForUsageRecords(issueKey, 3);
    const [compaction] = getCompactions(issueKey);
    report(`L6/5 ${issueKey}: compaction pre=${compaction.preTokens} post=${compaction.postTokens}, its turn ${formatUsage(usagesAtCompaction[2])}; sleeping ${longIdleMinutes} min`);

    await new Promise((resolve) => setTimeout(resolve, compactedAt + (longIdleMinutes ?? 0) * 60 * 1000 - Date.now()));
    await handOverWithRecallAsk('perTurn');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length >= 3);
    const recalled = getAiComments(state).at(-1);
    assert.ok(recalled && checkRevealsCommittedWord('perTurn', recalled.text), `the answer still reveals the word of the first turn's digest (got "${recalled?.text}")`);
    await waitFor(`${issueKey}'s process stopped after the late turn`, perTurnStopTimeoutMs, () => countIdleStops(issueKey) === 4);
    // A measurement for the plan's table, not a cache proof (a resume after a compaction rewrites the compacted prefix).
    const usages = await waitForUsageRecords(issueKey, 4);
    report(`L6/5 ${issueKey}: resume ${longIdleMinutes} min after the compaction turn: ${formatUsage(usages[3])}`);
  });

  it('decoy: with the stored session id released, the same hand-over starts a fresh session that cannot reveal the secret word — the recall checks are load-bearing', async () => {
    const issueKey = getIssueKey('perTurn');
    await deleteRevealingAiComments('perTurn');
    const aiCommentsBefore = getAiComments(await getRequester().getIssueState(issueKey)).length;
    await stopCharness();
    await releaseStoredSession(issueKey);
    const outputStart = await startCharness();
    await handOverWithRecallAsk('perTurn');
    const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length > aiCommentsBefore);
    const answer = getAiComments(state).at(-1);
    assert.ok(answer && !checkRevealsCommittedWord('perTurn', answer.text), `a fresh session cannot reveal the word, though its prompt holds the digest (got "${answer?.text}")`);
    const bootOutput = charnessOutput.slice(outputStart);
    assert.ok(!bootOutput.includes(`[ensure] resumed the sleeping session of ${keyToString(makeJiraKey(issueKey))}`), 'nothing was resumed');
    assert.ok(bootOutput.split('\n').some((line) => line.startsWith(`[ClaudeJson] spawn ${keyToString(makeJiraKey(issueKey))} session=`) && line.includes(' resume=false ')), 'the hand-over started a fresh session');
    report(`decoy ${issueKey}: fresh session answered ${answer.id} "${answer.text}" (expected ${unknownSecretWordAnswer} or any word that does not match the digest)`);
  });

  describe('prompt context (the Jira prompt context plan, S7)', { skip: mediaIssueKey ? false : `set JIRA_LIVE_MEDIA_ISSUE to run` }, () => {
    const mediaAskText = [
      'Look at the screenshot named unique-shot.png in the description and at the video probe-clip.mp4 in the first comment.',
      'Reply with ONE final answer of three parts: (1) the picture\'s size in pixels as WxH, (2) the colour of its leftmost and of its rightmost vertical bar, (3) the video\'s duration in whole seconds as "N s".',
      'Fetch the originals with the attachment tool. Look at the picture itself for its colours, measure its size however you like, and measure the video by running `ffmpeg -i <its file>` (ffmpeg is on your PATH; there is no ffprobe) and reading its Duration line; do not guess.',
    ].join(' ');
    const followUpText = 'Thanks. One more question: what was the file name of the video? Reply with a final answer of that name only.';
    const compactAskText = 'Please compact this conversation now (the compact_conversation tool), then reply with a final answer whose text is exactly: COMPACTED';

    function getMediaIssueKey(): string {
      if (!mediaIssueKey) throw new Error('JIRA_LIVE_MEDIA_ISSUE is not set');
      return mediaIssueKey;
    }

    // An earlier run may have left a conversation and downloaded files behind: this issue's conversation starts over
    // (a fresh session's prompt is the whole issue) and its files are fetched again.
    before(async () => {
      const issueKey = getMediaIssueKey();
      await stopCharness();
      await releaseStoredSession(issueKey);
      fs.rmSync(path.join(resolveThreadFilesDir(dataDir, makeJiraKey(issueKey)), jiraFilesDirName), { recursive: true, force: true });
      await startCharness();
    });

    /** Ask in a comment, hand the issue over again, and resolve the AI comments once a new answer is there and the issue is back with the requester. */
    async function askAndWait(issueKey: string, askText: string): Promise<LiveComment[]> {
      await getRequester().addComment(issueKey, askText);
      const state = await getRequester().getIssueState(issueKey);
      const aiCommentsBefore = getAiComments(state).length;
      if (state.isDone) await getRequester().reopenIssue(issueKey);
      // Assigning the AI again is no new hand-over: the issue must first be with someone else.
      if (state.assigneeAccountId === config.accountId) await getRequester().assignIssue(issueKey, getRequester().accountId);
      await getRequester().assignIssue(issueKey, config.accountId);
      return getAiComments(await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length > aiCommentsBefore));
    }

    it('live 1 — pasted media: the agent fetches the screenshot and the video through the attachment tool and measures them (ffmpeg is on its PATH)', async () => {
      const issueKey = getMediaIssueKey();
      const comments = await askAndWait(issueKey, mediaAskText);
      const answer = comments.at(-1)?.text ?? '';
      const prompt = getLastPrompt(issueKey);
      assert.match(prompt, /\[image: unique-shot\.png — attachment \d+\]/, 'the prompt shows the screenshot where it sat');
      assert.match(prompt, /\[video: probe-clip\.mp4 — attachment \d+\]/, 'and the video');
      assert.match(prompt, /^Attachments \(\d+\):$/m, 'and lists the attachments');
      const toolUses = getToolUseBlocks(readTranscriptLines(issueKey));
      const toolNames = toolUses.flatMap((block) => (block.name ? [block.name] : []));
      assert.ok(toolNames.some((name) => name.endsWith('jira_get_attachment')), `the agent used the attachment tool (tools used: ${[...new Set(toolNames)].join(', ')})`);
      const downloadDir = path.join(resolveThreadFilesDir(dataDir, makeJiraKey(issueKey)), jiraFilesDirName);
      const downloaded = fs.existsSync(downloadDir) ? fs.readdirSync(downloadDir).filter((name) => !name.endsWith('.tmp')) : [];
      assert.ok(downloaded.some((name) => name.endsWith('unique-shot.png')) && downloaded.some((name) => name.endsWith('probe-clip.mp4')), `the originals were saved (${downloaded.join(', ')})`);
      const commands = toolUses.flatMap((block) => (block.input?.command ? [block.input.command] : []));
      assert.ok(commands.some((command) => /(?:^|[\s;&|(])ffmpeg\s/.test(command)), `the agent ran ffmpeg by its name (commands: ${commands.join(' ; ')})`);
      assert.match(answer, /640\s*[x×]\s*360/, `the answer gives the picture's size (got "${answer}")`);
      assert.ok(/black/i.test(answer) && /white/i.test(answer), `and the colours of its outer bars, which only a look at the picture gives (got "${answer}")`);
      assert.match(answer, /\b2(?:\.\d+)?\s*(?:s\b|sec)/i, `and the video's duration (got "${answer}")`);
      report(`live 1 ${issueKey}: answered "${answer}"; tools ${[...new Set(toolNames)].join(', ')}; saved ${downloaded.join(', ')}`);
    });

    it('live 2 — a later hand-over carries only what changed since the agent\'s last prompt', async () => {
      const issueKey = getMediaIssueKey();
      const comments = await askAndWait(issueKey, followUpText);
      const prompt = getLastPrompt(issueKey);
      assert.ok(prompt.includes('what changed since your last prompt:'), `a delta:\n${prompt}`);
      assert.ok(prompt.includes(`> ${followUpText}`) && prompt.includes('(new):'), 'the new comment is in it');
      assert.match(prompt, /Unchanged since your last prompt: .*description/, 'the description was left out and named');
      assert.ok(!prompt.includes('[image: unique-shot.png'), 'the screenshot placeholder is not told twice');
      assert.match(comments.at(-1)?.text ?? '', /probe-clip/, 'the agent still knows the video\'s name from its context');
      report(`live 2 ${issueKey}: delta of ${prompt.length} characters; answered "${comments.at(-1)?.text}"`);
    });

    it('live 3 — a compaction the agent runs on request makes the next prompt the whole issue again', async () => {
      const issueKey = getMediaIssueKey();
      const compactionsBefore = getCompactions(issueKey).length;
      const comments = await askAndWait(issueKey, compactAskText);
      assert.match(comments.at(-1)?.text ?? '', /COMPACTED/);
      await waitFor(`${issueKey}'s compaction ran`, answerTimeoutMs, () => getCompactions(issueKey).length > compactionsBefore);
      await waitFor('the bot noted the reset', answerTimeoutMs, () => charnessOutput.includes(`[jira] ${issueKey}: its context was reset (compaction (manual))`));
      await askAndWait(issueKey, followUpText);
      const prompt = getLastPrompt(issueKey);
      assert.ok(!prompt.includes('what changed since your last prompt:'), 'not a delta any more');
      assert.ok(prompt.includes('\nFields:\n') && prompt.includes('\nDescription:\n') && /\nComments \(\d+, oldest first\):/.test(prompt), `the whole issue:\n${prompt.slice(0, 600)}`);
      assert.match(prompt, /\[image: unique-shot\.png — attachment \d+\]/, 'the screenshot is told again');
      report(`live 3 ${issueKey}: whole prompt of ${prompt.length} characters after the compaction`);
    });

    it('live 4 — a jira.json that names neither model nor effort: every session ran on opus with high effort', () => {
      const raw: { model?: string; effort?: string } = JSON.parse(fs.readFileSync(getJiraConfigPath(dataDir), 'utf8'));
      assert.deepEqual([raw.model, raw.effort], [undefined, undefined], 'the precondition: jira.json names neither');
      const spawns = charnessOutput.split('\n').filter((line) => line.startsWith('[ClaudeJson] spawn jira:'));
      assert.ok(spawns.length > 0);
      for (const line of spawns) assert.match(line, / effort=high model=opus /, line);
      const inits = [mediaIssueKey ?? '', ...sessionScenarios.map(getIssueKey)].flatMap((issueKey) => getSeenInits(issueKey).concat(readStreamLines(issueKey).filter((line) => line.type === 'system' && line.subtype === 'init')));
      assert.ok(inits.length > 0 && inits.every((init) => /opus/i.test(init.model ?? '')), `the agents report the model they ran: ${[...new Set(inits.map((init) => init.model))].join(', ')}`);
    });
  });

  describe('trusted group (needs JIRA_LIVE_TRUSTED_GROUP)', { skip: trustedGroupName ? false : 'set JIRA_LIVE_TRUSTED_GROUP to run' }, () => {
    function getTrustedGroupName(): string {
      if (!trustedGroupName) throw new Error('JIRA_LIVE_TRUSTED_GROUP is not set');
      return trustedGroupName;
    }

    it('live T1 — the site resolves the group by its exact name and lists the requester among its members; the instance named it and logged no "nothing filters" line', async () => {
      const raw: { trustedGroup?: string } = JSON.parse(fs.readFileSync(getJiraConfigPath(dataDir), 'utf8'));
      assert.equal(raw.trustedGroup, getTrustedGroupName(), 'the precondition: jira.json names the group');
      const group = await aiClient.getGroupByName(getTrustedGroupName());
      assert.ok(group, `the site has a group named exactly "${getTrustedGroupName()}"`);
      const members = await aiClient.getGroupMembers(group.groupId);
      assert.ok(members.some((member) => member.accountId === getRequester().accountId), 'the requester is a member');
      assert.ok(!charnessOutput.includes(jiraNoTrustedGroupLogLine), 'the instance booted with a group');
      assert.ok(!/the trusted group ".*" has no members/.test(charnessOutput), 'and the group was not empty');
      report(`live T1: group "${getTrustedGroupName()}" has ${members.length} member(s), the requester among them`);
    });

    it('live T2 — an issue a member created and hands over is answered; its prompt holds the member\'s own text in full, carries no marker for it and explains what a marker is', async () => {
      const probeText = 'Reply with ONE final answer whose text is exactly: TRUST-OK';
      const issueKey = await getRequester().createIssue(projectKey, `[charness trusted-group] ${getTrustedGroupName()}`, probeText);
      issueKeys.set('trustedGroup', issueKey);
      await getRequester().assignIssue(issueKey, config.accountId);
      const state = await waitForHandBack(issueKey, answerTimeoutMs, (comments) => comments.length > 0);
      assert.match(getAiComments(state).at(-1)?.text ?? '', /TRUST-OK/);
      const prompt = getLastPrompt(issueKey);
      assert.ok(prompt.includes(`> ${probeText}`), `the member's own description is in the prompt:\n${prompt}`);
      assert.ok(prompt.includes('Parts marked [withheld: …] were written by people outside the trusted group'), 'the note explains the marker');
      assert.ok(!prompt.includes('[withheld: written or edited'), 'nothing of the member\'s own was withheld');
      report(`live T2 ${issueKey}: answered, prompt of ${prompt.length} characters`);
    });

    it('live M1 — an @-mention of the AI account by a member wakes it on an issue that is not handed to it: answered by a comment, the assignee and the status stay', async () => {
      const probeText = 'Reply with ONE final answer whose text is exactly: MENTION-OK. Do not change anything.';
      const issueKey = await getRequester().createIssue(projectKey, `[charness mention] ${getTrustedGroupName()}`, 'A question to the AI in a comment.');
      issueKeys.set('mention', issueKey);
      // The requester holds the issue itself; the AI is never assigned it.
      await getRequester().assignIssue(issueKey, getRequester().accountId);
      const postedAt = Date.now();
      const commentId = await getRequester().addMentionComment(issueKey, config.accountId, probeText);
      const state = await waitForAnswer(issueKey, answerTimeoutMs, (comments) => comments.length > 0);
      assert.match(getAiComments(state).at(-1)?.text ?? '', /MENTION-OK/);
      // The answer notifies its requester at the top: its first paragraph holds a real mention node of the requester.
      assert.deepEqual(getAiComments(state).at(-1)?.leadingMentionAccountIds, [getRequester().accountId], 'the answer starts with a mention of the requester');
      assert.equal(state.assigneeAccountId, getRequester().accountId, 'the issue is still the requester\'s — nothing was handed back');
      assert.equal(state.isDone, false, 'and in the status it had');
      const prompt = getLastPrompt(issueKey);
      assert.ok(prompt.includes(`you were mentioned by `) && prompt.includes(` in comment ${commentId}]`), `the header names the mention:\n${prompt}`);
      assert.ok(prompt.includes('The issue is not handed to you (assignee: '), 'the note says the issue is not handed over');
      assert.ok(prompt.includes('Answer only:'), 'and that the agent answers only');
      const closed = getClosedRequests(issueKey);
      assert.deepEqual(closed.map((record) => [record.origin?.kind, record.closeReason]), [['trackerMention', 'final']]);
      assert.equal(closed[0].origin?.attributes.triggerId, `mention:${commentId}`);
      assert.equal(getPolledDecisions(charnessOutput).filter(({ decision, issueKey: decided }) => decided === `${issueKey}#mention:${commentId}` && decision === 'request').length, 1, 'one request for the comment');
      report(`live M1 ${issueKey}: answered ${Math.round((Date.now() - postedAt) / 1000)} s after the mention`);
    });
  });

  it('every Jira session loaded only the bot\'s MCP server (R8)', () => {
    recordSessionInits();
    for (const scenario of sessionScenarios) {
      const inits = getSeenInits(getIssueKey(scenario));
      assert.ok(inits.length > 0, `${scenario}: a session init was read`);
      for (const init of inits) {
        assert.deepEqual((init.mcp_servers ?? []).map((server) => server.name), [botMcpServerName], `${scenario}: only the bot MCP`);
      }
      report(`${scenario} mcp_servers: ${JSON.stringify(inits.map((init) => init.mcp_servers))}`);
    }
  });

  it('no Telegram path was reached', async () => {
    assert.ok(!charnessOutput.includes(telegramCallRefusedLogPrefix), 'no Telegram API call reached the guard');
    assert.ok(!charnessOutput.includes(TelegramDisabledError.name));
    assert.ok(!charnessOutput.includes(notTelegramChatPhrase), 'no Telegram primitive was handed a Jira conversation');
  });

  it('stops cleanly: charness and its private tmux server gone, the ports free, the default tmux server unchanged', async () => {
    await stopCharness();
    killInstanceTmuxServer();
    assert.equal(listTmuxSessions(['-S', socketPath]), null, 'the private server is gone');
    for (const port of getInstancePorts()) assert.ok(await checkIsPortFree(port), `port ${port} is free`);
    const defaultTmuxSessionsAfter = listTmuxSessions([]);
    report(`default tmux server after: ${defaultTmuxSessionsAfter === null ? 'not running' : `${defaultTmuxSessionsAfter.length} session(s)`}`);
    assert.deepEqual((defaultTmuxSessionsBefore ?? []).filter((name) => !(defaultTmuxSessionsAfter ?? []).includes(name)), [], 'no session of the default server disappeared');
    assert.deepEqual((defaultTmuxSessionsAfter ?? []).filter((name) => name.includes(projectKey)), [], 'nothing of the instance on the default server');
  });
});
