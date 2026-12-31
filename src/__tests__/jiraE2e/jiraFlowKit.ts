/**
 * @description What the Jira connector's process-level flows share (Jira connector plan J7, R6, R11, R32): the people,
 * statuses and project of the fake site, the fake Jira itself, the instance's layout and its env file, starting charness
 * the way an isolated instance is started (`scripts/run-isolated.sh` with only its env file), the readers of the fake
 * `claude`'s logs and the instance's request history, and the flow parts every flow runs — the isolation check before the
 * boot and the invariants after the last step. Matches neither runner glob.
 *
 * The flows are independent journeys, one file each (`jiraConnectorE2e` — requests and the session lifecycle,
 * `jiraPromptE2e` — what the prompts carry, `jiraTrustE2e` — the trusted group and mentions, `jiraCommentWakeE2e` — a
 * comment on a handed issue, an acting mention, the resume after a restart, `jiraScheduleE2e` — the agent's watch on a worker that wakes
 * it in the issue), so they run in parallel.
 * Each runs in a process of its own: the state below (the layout, the started charness, the fake Jira) is that flow's.
 */

import { after, before, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FakeJira, type FakeJiraIssue } from './fakeJira';
import {
  assertMcpListeningOn,
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getInstanceEnvNames,
  getProcessEnvNames,
  getTmuxEnv,
  getUnservedPort,
  IsolatedCharness,
  isolatedLaunchEnvNames,
  listTmuxServerSocketNames,
  listTmuxSessions,
  readClosedRequests as readClosedRequestsOf,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from '../e2e/isolatedCharness';
import { getPollJqlProjectKeys } from './charnessLog';
import {
  checkHasFlag,
  fakeClaudeHoldReleaseFileName,
  fakeClaudeBackgroundReleaseFileName,
  fakeClaudeLogFileNames,
  getFlagValues,
  getForeignAgentEnvNames,
  requiredJiraSessionFlags,
  type FakeClaudeAnswer,
  type FakeClaudePrompt,
  type FakeClaudeToolCall,
  type FakeClaudeTurn,
} from './fakeClaudeContract';
import { getAdfText } from '../../connectors/jira/adf';
import { JiraContextLedger } from '../../connectors/jira/contextLedger';
import type { ClosedRequestRecord } from '../../requests/types';
import { testTimingsEnvName, type TestTimings } from '../../testTimings';
import { agentLaunchedAtVariableName } from '../../utils/agentLaunchTime';
import { notTelegramChatPhrase } from '../../connectors/telegram/foreignKeyFallbacks';
import { foreignKeyAccessorErrorPrefix } from '../../connectors/telegram/sessionKeyCodec';
import { TelegramDisabledError, telegramCallRefusedLogPrefix } from '../../connectors/telegram/telegramCallGuard';
import { checkIsProcessAlive } from '../recordedProcess';


export const aiAccount = { accountId: 'ai-account', accountType: 'atlassian', displayName: 'AI' };
const aiCredentials = { email: 'ai@example.com', apiToken: 'fake-token' };
export const requester = { accountId: 'requester-account', accountType: 'atlassian', displayName: 'Requester' };
/** A second person of the project, who hands an issue over while the requester's request is still open (R34). */
export const colleague = { accountId: 'colleague-account', accountType: 'atlassian', displayName: 'Colleague' };
/** The trusted group's members are the requester and the colleague; this person and the automation are not in it. */
export const outsider = { accountId: 'outsider-account', accountType: 'atlassian', displayName: 'Outsider' };
export const automation = { accountId: 'rule-account', accountType: 'app', displayName: 'Automation' };
/** A second app account — a member of the trusted group like any app user of a real site, but never named in a flow's `trustedApps`. */
export const unlistedApp = { accountId: 'unlisted-app-account', accountType: 'app', displayName: 'Unlisted App' };
export const trustedGroupName = 'ai-trusted';
const inProgress = { id: '10001', name: 'In Progress' };
export const toDo = { id: '10000', name: 'To Do' };
export const projectFolder = 'proj';
/** Project memory the agent loads from its working folder and every parent: one in the folder, one above it. */
const claudeMemoryFileName = 'CLAUDE.md';
/** The instance's secret: the AI account's token, which jira.json takes from the env file. */
const instanceTokenEnvName = 'CHARNESS_JIRA_AI_API_TOKEN';
/** The shortest poll `jira.json` allows (the instance polls faster: {@link jiraFlowTestTimings}). */
const pollIntervalSeconds = 10;
/**
 * The production windows the flows would wait out, shortened (`CHARNESS_TEST_TIMINGS`): a 2 s poll instead of `jira.json`'s
 * 10 s floor, the wake-up engine's sweep and first re-post retry at 10 s instead of a minute each. What the steps count
 * stays the same — polls, sweeps, retries — only their spacing shrinks.
 */
const jiraFlowTestTimings = {
  jiraPollIntervalMs: 2_000,
  requestSweepIntervalMs: 10_000,
  requestFirstPostRetryDelayMs: 10_000,
} satisfies TestTimings;
/** What `CHARNESS_TEST_TIMINGS` carries: the shortened windows above and the flow's own; with a stretched poll, not the seam's poll interval. */
function getFlowTestTimings(extraTimings: TestTimings | undefined, pollSeconds: number | null): TestTimings {
  const { jiraPollIntervalMs, ...otherTimings } = jiraFlowTestTimings;
  return { ...(pollSeconds === null ? { jiraPollIntervalMs } : {}), ...otherTimings, ...extraTimings };
}
/** The poll interval the instance logs at its boot: `jira.json`'s own when a flow stretched it, else the seam's. */
function getLoggedPollSeconds(pollSeconds: number | null): number {
  return pollSeconds ?? jiraFlowTestTimings.jiraPollIntervalMs / 1000;
}
/** The `slow-once` turn: longer than a stop plus a boot of the instance (each a few seconds), so its process is adopted mid-turn. */
const slowTurnMs = 20_000;
/** The cap of an `answer-after-queued` turn: five polls, by which the hand-over made mid-turn has long become a request. */
const queuedWaitMaxMs = 5 * jiraFlowTestTimings.jiraPollIntervalMs;
/** The shortest useful one, so the killed agent's request is taken up by the first sweep after it. */
const backstopMinutes = '0.1';
/** The idle mark (lifecycle plan L3): an answered issue's process is compacted and stopped this long after its last activity. */
const idleMinutes = '0.5';

const bootTimeoutMs = 60 * 1000;
/** A poll, a session start and a turn, with room to spare. */
export const answerTimeoutMs = 60 * 1000;
/** The backstop window plus the wake-up engine's sweep and a resume, with room to spare. */
export const resumeTimeoutMs = 3 * 60 * 1000;
/** The idle window, the compaction turn and the stop, with room to spare. */
export const idleStopTimeoutMs = 2 * 60 * 1000;
/** A per-turn stop follows the answer at once — well inside the 30 s idle window, which would stop the process too (L5). */
export const perTurnStopTimeoutMs = 15 * 1000;
/** The bound of a wait for the next two polls: the time of five, as the polls come every interval after the last ENDED. */
export const restartPollWaitMs = 5 * jiraFlowTestTimings.jiraPollIntervalMs;

let layout: IsolatedInstanceLayout | null = null;
/** The fake Jira of this flow's process; started by {@link registerJiraFlowHooks}. */
export const fakeJira = new FakeJira({ aiAccount, credentials: aiCredentials, statuses: [toDo, inProgress] });
let charness: IsolatedCharness | null = null;
let defaultTmuxSessionsBefore: string[] = [];
/** The bot MCP's port, the same on every start: a re-adopted agent keeps the address of its launch (see {@link assertMcpListeningOn}). */
let botMcpPort = 0;

export function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

export function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

/** The instance's tmux servers: the private TMUX_TMPDIR it is given. */
export function getInstanceTmuxEnv(): NodeJS.ProcessEnv {
  return getTmuxEnv(getLayout().tmuxTmpDir);
}

export function readFakeLog<TRecord>(fileName: string): TRecord[] {
  return readJsonLines<TRecord>(path.join(getLayout().fakeLogDir, fileName));
}

interface FakeLaunch {
  argv: string[];
  isSessionLaunch: boolean;
  pid: number;
  envNames: string[];
  home: string;
  /** The PATH the agent started with. */
  path: string;
}

/** A `/compact` turn the fake ran, with the session it compacted and the instruction that followed `/compact` (`compactions.jsonl`). */
export interface FakeCompaction {
  sessionId: string;
  pid: number;
  instruction: string;
}

/** Rewrite the persisted tool digests of the given conversations, as a bot build with other tools would find them (L4). */
export function markToolDigestStale(conversationKeys: string[]): void {
  const statePath = path.join(getLayout().dataDir, 'state.json');
  const persisted: { agents?: Record<string, { mcpToolDigest?: string }> } = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  for (const conversationKey of conversationKeys) {
    const agent = persisted.agents?.[conversationKey];
    assert.ok(agent?.mcpToolDigest, `${conversationKey} has a persisted tool digest to make stale`);
    agent.mcpToolDigest = 'a-digest-of-an-earlier-build';
  }
  fs.writeFileSync(statePath, JSON.stringify(persisted));
}

/** The jira flows ask the kit; the one implementation is `recordedProcess.ts`. */
export { checkIsProcessAlive };

export function getTurns(issueKey: string): FakeClaudeTurn[] {
  return readFakeLog<FakeClaudeTurn>(fakeClaudeLogFileNames.turns).filter((turn) => turn.issueKey === issueKey);
}

export function getAnswers(issueKey: string): FakeClaudeAnswer[] {
  return readFakeLog<FakeClaudeAnswer>(fakeClaudeLogFileNames.answers).filter((answer) => answer.issueKey === issueKey);
}

/** The last session launch the process `pid` was started by. */
export function getSessionLaunchOf(pid: number): FakeLaunch | undefined {
  return readFakeLog<FakeLaunch>(fakeClaudeLogFileNames.launches).filter((launch) => launch.isSessionLaunch && launch.pid === pid).at(-1);
}

/** Every user message the fake agent read for the issue, in order — the prompts, whole or delta. */
export function getPrompts(issueKey: string): FakeClaudePrompt[] {
  return readFakeLog<FakeClaudePrompt>(fakeClaudeLogFileNames.prompts).filter((prompt) => prompt.issueKey === issueKey);
}

/** Every user message the fake agent read that names the request: its prompt, the bot's reminders of it (which name no issue), its updates. */
export function getPromptsOfRequest(requestId: string): FakeClaudePrompt[] {
  return readFakeLog<FakeClaudePrompt>(fakeClaudeLogFileNames.prompts).filter((prompt) => prompt.requestId === requestId);
}

export function getToolCalls(issueKey: string): FakeClaudeToolCall[] {
  return readFakeLog<FakeClaudeToolCall>(fakeClaudeLogFileNames.toolCalls).filter((call) => call.issueKey === issueKey);
}

/** The fake's launches of the process that read this prompt. */
export function getLaunchOfPrompt(prompt: FakeClaudePrompt): FakeLaunch | undefined {
  return getSessionLaunchOf(prompt.pid);
}

/** What a delta prompt says first; a whole prompt starts its issue with the fields block instead. */
const deltaPromptPhrase = 'what changed since your last prompt:';
export const isDeltaPrompt = (text: string): boolean => text.includes(deltaPromptPhrase);
export const isWholePrompt = (text: string): boolean => !isDeltaPrompt(text) && text.includes('\nFields:\n') && /\nComments(?: \(\d+, oldest first\):|: none)/.test(text);

export function getCommentTexts(issue: FakeJiraIssue): string[] {
  return issue.comments.map((comment) => getAdfText(comment.body));
}

/** The line a progress comment gets on top once its request's final answer stands below it. */
export const closedProgressLinePrefix = /^✅ Done \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC: these were interim notes, the answer is in a newer comment\.\n/;

/** A comment's text without the closing line a final answer puts on top of a progress comment. */
export function getTextWithoutClosedLine(text: string): string {
  return text.replace(closedProgressLinePrefix, '');
}

export function readClosedRequests(): ClosedRequestRecord[] {
  return readClosedRequestsOf(getLayout());
}

export function getClosedRequest(requestId: string): ClosedRequestRecord | undefined {
  return readClosedRequests().find((record) => record.id === requestId);
}

/** The hand-backs Jira received for the issue: every assignee change the connector made. */
export function countAssigneeChanges(issueKey: string): number {
  return fakeJira.requestLog.filter((request) => request === `PUT /rest/api/3/issue/${issueKey}/assignee`).length;
}

/** How many requests of the issue are closed (final, question, superseded) in the history. */
export function countClosedRequestsOf(issueKey: string): number {
  return readClosedRequests().filter((record) => record.origin.attributes.issueKey === issueKey).length;
}

/** Let the first turn of a `hold-once` conversation end: the fake answers it. */
export function releaseHeldTurn(): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeHoldReleaseFileName), '');
}

/** End the background command a `progress-wait` (or `background-notify`) agent left running: its end starts the agent's own turn. */
export function releaseBackgroundTask(): void {
  fs.writeFileSync(path.join(getLayout().fakeStateDir, fakeClaudeBackgroundReleaseFileName), '');
}

/** How many blocks of the issue the conversation's agent has taken in (the Jira context ledger's sent-set, read from disk): 0 until a prompt is taken in. */
export function countTakenInBlocksOf(issueKey: string): number {
  return Object.keys(JiraContextLedger.createForDataDir(getLayout().dataDir).getSnapshot(issueKey).sent).length;
}

/** How many polls of the instance opened a request on the issue (the bot's own `[jira] poll:` line, which may list other issues first). */
export function countRequestPollsOf(issueKey: string): number {
  return getCharness().output.match(new RegExp(`\\[jira\\] poll: .*\\b${issueKey} request`, 'g'))?.length ?? 0;
}

/**
 * Hand the issue over as `person` and wait until the agent got the prompt, answered, the request closed and the
 * issue is back with `person` (the sink comments and hands back, then the ledger closes the request — a next hand-over must not
 * race either).
 * Resolves the text of the prompt this hand-over brought.
 */
export async function handOverAndAwaitAnswer(issueKey: string, person: typeof requester = requester): Promise<string> {
  const closedBefore = countClosedRequestsOf(issueKey);
  const promptsBefore = getPrompts(issueKey).length;
  handIssueToAi(issueKey, person);
  await waitFor(`${issueKey}: its prompt read, answered and closed`, answerTimeoutMs, () =>
    getPrompts(issueKey).length > promptsBefore && countClosedRequestsOf(issueKey) > closedBefore);
  await waitFor(`${issueKey} handed back`, answerTimeoutMs, () => fakeJira.getIssue(issueKey).assignee?.accountId === person.accountId);
  return getPrompts(issueKey)[promptsBefore].text;
}

/** Hand the issue to the AI as `person`: they take it first, as one does in Jira before assigning it on. */
export function handIssueToAi(issueKey: string, person: typeof requester): void {
  fakeJira.assignIssue(issueKey, person, person);
  fakeJira.assignIssue(issueKey, aiAccount, person);
}

export function waitFor(description: string, timeoutMs: number, check: () => boolean): Promise<void> {
  return getCharness().waitFor(description, timeoutMs, check);
}

/**
 * Start charness the way an isolated instance is started: `run-isolated.sh` with only its env file.
 * Ready = the poll started, which the boot does only after the bot MCP is up on its fixed port, and its JQL is
 * logged: the connector logs that line right after the "polling" one, and a read between the two sees only the first.
 */
export async function startCharness(pollSeconds: number | null = null): Promise<void> {
  charness ??= new IsolatedCharness(getLayout());
  const outputStart = charness.output.length;
  await charness.start(
    bootTimeoutMs,
    // `PROJ`, and the flow's extra projects after it (`extraProjectKeys`).
    (runOutput) => runOutput.includes(`[jira] polling ${['PROJ', ...extraProjectKeys].join(', ')} every ${getLoggedPollSeconds(pollSeconds)} s`) && getPollJqlProjectKeys(runOutput).length > 0,
  );
  assertMcpListeningOn(charness.output.slice(outputStart), botMcpPort);
}

/**
 * @description Start charness with its Jira poll at `pollSeconds` — `jira.json`'s own interval, the test seam's 2 s dropped — or,
 * `null`, back at the seam's 2 s. The instance's files are rewritten first, so the call goes between a stop and a start. With a
 * poll that long, only a wake-up (`pollSoon`) can start a waiting issue before the test gives up on it.
 */
export async function startCharnessWithPoll(pollSeconds: number | null): Promise<void> {
  if (!instanceFiles) throw new Error('the instance files are not written yet');
  writeInstanceFiles(instanceFiles.ports, instanceFiles.config, pollSeconds);
  await startCharness(pollSeconds);
}

/** E7: a file well beyond what a prompt or a buffered download would hold. */
export const largeAttachmentBytes = 5 * 1024 * 1024;
/** E8: a comment over the prompt's per-text spill limit. */
export const spilledCommentWords = 1200;
export const spilledCommentWord = 'abcdefghij';

/** E9: the tool the agents are given by `agentBinaries`: not an `ffmpeg` — one already on the box's PATH would pass without the link. */
export const probeToolName = 'e2e-tool';
export const probeToolMarker = 'e2e-tool-marker';

export function getProbeToolPath(): string {
  const toolPath = path.join(getLayout().testRoot, 'tools', 'real-e2e-tool');
  fs.mkdirSync(path.dirname(toolPath), { recursive: true });
  fs.writeFileSync(toolPath, `#!/bin/sh\necho ${probeToolMarker}\n`, { mode: 0o755 });
  return toolPath;
}

/** The fake Jira's base url, kept for a `jira.json` rewrite between a stop and a restart. */
let jiraBaseUrl = '';

/** The repository names the flow's project lists (`repos`, the shared todo boards); `null` = none, as most flows boot. */
let projectRepositoryNames: string[] | null = null;

/** The allowlisted projects besides `PROJ` (same folder, same trigger status); none for most flows. */
let extraProjectKeys: readonly string[] = [];

/**
 * Write `jira.json` for the instance; `adapter` is the json-stream lifecycle its sessions run on, `trustedGroup` the group that
 * filters whose text counts, `trustedApps` the account ids of the apps that count with it (absent: every app does).
 */
export function writeJiraConfig(
  adapter: 'claude-json-stream' | 'claude-per-turn',
  trustedGroup?: string,
  pollSeconds: number = pollIntervalSeconds,
  trustedApps?: string[],
  mentionMode?: 'answer' | 'act',
): void {
  fs.writeFileSync(path.join(getLayout().dataDir, 'jira.json'), JSON.stringify({
    site: 'example.atlassian.net',
    baseUrl: jiraBaseUrl,
    email: aiCredentials.email,
    apiToken: `\${${instanceTokenEnvName}}`,
    accountId: aiAccount.accountId,
    projects: {
      PROJ: { folder: projectFolder, triggerStatuses: [inProgress.name], ...(projectRepositoryNames === null ? {} : { repos: projectRepositoryNames }) },
      ...Object.fromEntries(extraProjectKeys.map((projectKey) => [projectKey, { folder: projectFolder, triggerStatuses: [inProgress.name] }])),
    },
    pollIntervalSeconds: pollSeconds,
    adapter,
    ...(trustedGroup === undefined ? {} : { trustedGroup }),
    ...(trustedApps === undefined ? {} : { trustedApps }),
    ...(mentionMode === undefined ? {} : { mentionMode }),
    // E9: a name found on no PATH of the box, mapped to a stub; the agents must find it by name.
    agentBinaries: { [probeToolName]: getProbeToolPath() },
  }, null, 2));
}

/** The `jira.json` a flow boots with: the json-stream lifecycle its sessions run on, and the trusted group, if any. */
export interface JiraFlowConfig {
  adapter: 'claude-json-stream' | 'claude-per-turn';
  trustedGroup?: string;
  /** `jira.json` `trustedApps` (needs `trustedGroup`); absent = the key is not written, every app is trusted. */
  trustedApps?: string[];
  /** The project's `repos` (the shared todo boards, D57); absent = none. */
  repos?: string[];
  /** `jira.json` `mentionMode` (needs `trustedGroup`); absent = the key is not written (answer only). */
  mentionMode?: 'answer' | 'act';
  /** `REQUEST_BACKSTOP_MINUTES`; absent = the kit's 0.1 (a killed agent's request is taken up by the first sweep after it). */
  backstopMinutes?: string;
  /** Windows the flow shortens beyond the ones every Jira flow does (`CHARNESS_TEST_TIMINGS`). */
  extraTimings?: TestTimings;
  /** Projects allowlisted besides `PROJ`, in the same folder and trigger status (several projects' issues); absent = none. */
  extraProjectKeys?: string[];
  /** `AGENT_IDLE_MINUTES`; absent = the kit's 0.5 (a flow whose idle process must outlive a restart and a poll sets it longer). */
  idleMinutes?: string;
}

/** What the flow's files were written from: a restart that changes the poll writes them again from the same. */
let instanceFiles: { ports: InstancePorts; config: JiraFlowConfig } | null = null;

interface InstancePorts {
  openCode: number;
  botMcp: number;
}

function writeInstanceFiles(ports: InstancePorts, config: JiraFlowConfig, pollSeconds: number | null = null): void {
  const instance = getLayout();
  instanceFiles = { ports, config };
  projectRepositoryNames = config.repos ?? null;
  extraProjectKeys = config.extraProjectKeys ?? [];
  writeJiraConfig(config.adapter, config.trustedGroup, pollSeconds ?? pollIntervalSeconds, config.trustedApps, config.mentionMode);

  const claudeBin = writeFakeClaudeLauncher(instance, 'jira', { slowTurnMs, queuedWaitMaxMs });
  writeInstanceEnvFile(instance, {
    CONNECTORS: 'jira',
    DATA_DIR: instance.dataDir,
    WORK_ROOT: instance.workRoot,
    TMUX_SOCKET_NAME: instance.tmuxSocketName,
    TMUX_TMPDIR: instance.tmuxTmpDir,
    CLAUDE_BIN: claudeBin,
    OPENCODE_URL: `http://127.0.0.1:${ports.openCode}`,
    SCHEDULER_MCP_PORT: ports.botMcp.toString(),
    REQUEST_BACKSTOP_MINUTES: config.backstopMinutes ?? backstopMinutes,
    AGENT_IDLE_MINUTES: config.idleMinutes ?? idleMinutes,
    [testTimingsEnvName]: JSON.stringify(getFlowTestTimings(config.extraTimings, pollSeconds)),
    [instanceTokenEnvName]: aiCredentials.apiToken,
  });
}

/** The fake Jira dies with the process; everything else the flow started is swept by the shared helper. */
function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

/** A new issue in the trigger status; its summary names the fake agent's mode, `extraDescription` follows the default text. */
export function createIssue(key: string, mode: string, extraDescription = ''): void {
  fakeJira.createIssue({ key, summary: `[fake:${mode}] Task ${key}`, description: `Please handle ${key}.${extraDescription}`, statusId: inProgress.id, reporter: requester });
}

/**
 * @description The flow's `before` and `after`: a fresh layout under `layoutPrefix` (Claude memory in the project folder
 * and in WORK_ROOT above it, which the instance must boot and serve with), the fake Jira, the env file and `jira.json`
 * with `config`; the teardown stops everything the flow started. Call once, inside the flow's `describe`.
 */
export function registerJiraFlowHooks(options: { layoutPrefix: string; config: JiraFlowConfig }): void {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout(options.layoutPrefix, [projectFolder], getFlowDeadlineMs());
    for (const memoryFolder of [layout.workRoot, path.join(layout.workRoot, projectFolder)]) {
      fs.writeFileSync(path.join(memoryFolder, claudeMemoryFileName), '# Project memory\n');
    }
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    jiraBaseUrl = await fakeJira.start();
    botMcpPort = await getFreeFixedPort();
    writeInstanceFiles({ openCode: await getUnservedPort(), botMcp: botMcpPort }, options.config);
  });

  after(async () => {
    // A graceful stop first (the normal end); the synchronous sweep is the same one a signal or a crash runs.
    await charness?.stop();
    removeInstanceSync();
    await fakeJira.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
  });
}

/** @description The flow's first step: nothing of the instance runs yet, every folder is outside HOME, the env file is Jira's only. */
export function itHoldsIsolationBeforeBoot(): void {
  it('isolation holds before the first boot', () => {
    const instance = getLayout();
    assert.deepEqual(fs.readdirSync(instance.tmuxTmpDir), [], 'no tmux server of the instance is running yet');
    const realHome = fs.realpathSync(os.homedir());
    for (const dir of [instance.instanceHome, instance.dataDir, instance.workRoot, instance.tmuxTmpDir]) {
      assert.ok(!dir.startsWith(`${realHome}${path.sep}`), `${dir} is outside the user's HOME`);
    }
    const envNames = getInstanceEnvNames(instance);
    assert.ok(!envNames.includes('TELEGRAM_BOT_TOKEN'), 'no bot token');
    assert.ok(!envNames.some((name) => name.startsWith('ATLASSIAN_')), 'no Atlassian variables');
    for (const name of ['TMUX_SOCKET_NAME', 'TMUX_TMPDIR', 'DATA_DIR', 'WORK_ROOT']) assert.ok(envNames.includes(name), `${name} is set`);
  });
}

/** @description Boot the instance for the first time: charness runs with nothing but `run-isolated.sh`'s variables, and the poll names only the configured project. */
export async function bootJiraOnly(): Promise<void> {
  await startCharness();
  const pid = getCharness().pid;
  const envNames = pid === undefined ? null : getProcessEnvNames(pid);
  if (envNames !== null) assert.deepEqual([...envNames].sort(), [...isolatedLaunchEnvNames].sort());
  // The allowlist as Jira receives it: the poll's JQL names the configured projects and nothing else.
  assert.deepEqual(getPollJqlProjectKeys(getCharness().output), [['PROJ', ...extraProjectKeys]]);
}

/** The issue whose agent is mid-turn while the last steps read the instance's tmux server. */
const liveAgentIssueKey = 'PROJ-99';

/**
 * @description The flow's last steps: what every session launch, the agents' environment and the tmux calls of the whole
 * flow held. The checks read the instance's private tmux server, which ends with its last session — so an agent is left
 * mid-turn first (a flow on the per-turn lifecycle stops every other process after its turn).
 */
export function itHoldsTheInstanceInvariants(): void {
  it('an agent mid-turn keeps the instance\'s private tmux server up for the checks below', async () => {
    createIssue(liveAgentIssueKey, 'hang-once');
    handIssueToAi(liveAgentIssueKey, requester);
    await waitFor(`${liveAgentIssueKey}'s turn under way`, answerTimeoutMs, () => getTurns(liveAgentIssueKey).length === 1);
    assert.ok(checkIsProcessAlive(getTurns(liveAgentIssueKey)[0].pid), 'its process runs on the private server');
  });

  it('the agent and its tmux server hold no instance variable: the allowlist only (R32)', () => {
    const sessionLaunches = readFakeLog<FakeLaunch>(fakeClaudeLogFileNames.launches).filter((launch) => launch.isSessionLaunch);
    assert.ok(sessionLaunches.length > 0);
    for (const launch of sessionLaunches) {
      assert.equal(launch.home, getLayout().instanceHome, 'HOME is the launch environment\'s');
      assert.deepEqual(getForeignAgentEnvNames(launch.envNames), [], 'nothing but the allowlist');
      assert.ok(!launch.envNames.includes(instanceTokenEnvName), 'not the tracker token');
      // TGC-77: the skills restore's hook runs in a tracker agent too and tells this process's skill loads by its launch time.
      assert.ok(launch.envNames.includes(agentLaunchedAtVariableName), 'the launch time the skills restore reads');
      // E9: the tool folder leads every Jira agent's PATH.
      assert.ok(launch.path.startsWith(`${path.join(getLayout().dataDir, 'agent-bin')}:`), `PATH ${launch.path}`);
    }
    // Every session inherits the server's global environment, and any process on the server can read it back.
    const serverEnvironment = spawnSync('tmux', ['-L', getLayout().tmuxSocketName, 'show-environment', '-g'], { encoding: 'utf8', env: getInstanceTmuxEnv() });
    assert.equal(serverEnvironment.status, 0, 'the private server answered');
    const serverEnvNames = serverEnvironment.stdout.split('\n').filter(Boolean).map((line) => line.replace(/^-/, '').split('=')[0]);
    assert.ok(serverEnvNames.includes('HOME'), 'the server environment was read');
    assert.deepEqual(getForeignAgentEnvNames(serverEnvNames.filter((name) => name !== 'TMUX_TMPDIR')), [], 'the server started clean');
  });

  it('every session launch carried the Jira flags (R11)', () => {
    // The one refusal there is was provoked on purpose (E4: a conversation made unresumable).
    assert.deepEqual(readFakeLog<{ reason: string }>(fakeClaudeLogFileNames.violations).filter((violation) => !violation.reason.startsWith('No conversation found with session ID')), [], 'no launch was refused by the fake');
    const sessionLaunches = readFakeLog<FakeLaunch>(fakeClaudeLogFileNames.launches).filter((launch) => launch.isSessionLaunch);
    assert.ok(sessionLaunches.some((launch) => launch.argv.includes('--session-id')), 'a fresh launch');
    assert.ok(sessionLaunches.some((launch) => launch.argv.includes('--resume')), 'a resume launch');
    for (const launch of sessionLaunches) {
      for (const flag of requiredJiraSessionFlags) assert.ok(checkHasFlag(launch.argv, flag), `${flag.join(' ')} in ${launch.argv.join(' ')}`);
      // E11: a jira.json that names neither model nor effort — every launch still carries opus and high.
      assert.deepEqual(getFlagValues(launch.argv, '--model'), ['opus'], `--model in ${launch.argv.join(' ')}`);
      assert.deepEqual(getFlagValues(launch.argv, '--effort'), ['high'], `--effort in ${launch.argv.join(' ')}`);
    }
  });

  itReachedNoTelegramPath();

  it('every tmux call named the private server; nothing of the instance runs on the default tmux server', () => {
    // A call without `-L` would have started (or reached) a `default` server beside it.
    const instance = getLayout();
    assert.deepEqual(listTmuxServerSocketNames(instance.tmuxTmpDir), [instance.tmuxSocketName], 'one tmux server, the named one');
    const instanceSessions = new Set(listTmuxSessions(['-L', instance.tmuxSocketName], getInstanceTmuxEnv()));
    assert.ok(instanceSessions.size > 0);
    const defaultSessionsNow = listTmuxSessions([]);
    assert.deepEqual(defaultSessionsNow.filter((name) => instanceSessions.has(name)), []);
    assert.deepEqual(defaultSessionsNow.filter((name) => !defaultTmuxSessionsBefore.includes(name) && name.includes('PROJ')), []);
  });
}

/** @description The step that says no Telegram path was reached for the Jira conversations of the flow (R6): the output of the instance holds none of the guards' lines. */
export function itReachedNoTelegramPath(): void {
  it('no Telegram path was reached for the Jira conversations (R6)', () => {
    const output = getCharness().output;
    assert.ok(!output.includes(telegramCallRefusedLogPrefix), 'no Telegram API call reached the guard');
    assert.ok(!output.includes(TelegramDisabledError.name));
    // What a Telegram primitive says when a Jira key reaches it (a skipped primitive, the send queue's refusal).
    assert.ok(!output.includes(notTelegramChatPhrase), 'no Telegram primitive was handed a Jira conversation');
    assert.ok(!output.includes(foreignKeyAccessorErrorPrefix), 'no Telegram id was read off a Jira key');
  });
}
