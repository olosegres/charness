/**
 * @description The bot's slash commands and their buttons end to end, at PROCESS
 * level: the BUILT charness started the way an isolated instance is started
 * (`scripts/run-isolated.sh` with its own HOME config), serving Telegram only,
 * against a fake Bot API on loopback (`telegramE2e/fakeTelegram.ts`). The test
 * plays the operator in one forum topic and reads back what the bot posted and
 * edited. It is the wiring net under `bot.ts`'s decomposition: every command
 * below must keep answering, and every button keep acting, wherever its handler
 * lives. One flow, in order:
 *
 *   boot, with an empty `TZ` in the env file → the topic is bound to a folder; `/timezone` and `/status` name the machine's own zone
 *   → `/reminders`: the hub, the four-step wizard ending in the typed text, the
 *     reminder persisted as a bot-local one, listed, opened and deleted; a command
 *     typed while a wizard is open retires it
 *   → `/thinking` `/tool_results` `/subagent`: a picker per family, a tap persists
 *     the mode and re-renders the picker
 *   → `/model`: the picker, a tap and a typed pick answered while no agent runs (`/effort` — its picker, a tap
 *     while no agent runs, the default and «as in General» — is `effortDefaultE2e.test.ts`)
 *   → `/connect` `/disconnect`: the refusals that need no OpenCode
 *   → `/quitall`: refused outside General, naming itself as the menu spells it (no hyphen: Telegram cuts `/quit-all` to `/quit`)
 *   → a command nobody knows: the old `/unbind` and `/where`, and an unknown one while no agent runs, are answered;
 *     capital letters do not matter
 *   → `/limits_autoswitch` (+ the `/auto_continue_limits` alias) `/compact` `/compact_on_idle`: the picker and its tap,
 *     and the notices while no agent runs; a rung of a backend the list does not use yet (an account next to an
 *     OpenCode model) is asked about first — ✖️ Cancel keeps the list, ✅ Continue adds it (a stale Continue, a rung of
 *     a backend already in the list, a left-out rung included again: `fallbackChainCommand.test.ts`)
 *   → `/update`: the status of the bot's own updates — in a topic without buttons ("Change it in General"), in General with the controls;
 *     a tap and the typed forms write `autoUpdate` / `whatsNew` into `settings.json` beside the env file and re-render, a hand edit
 *     shows on the next render, `/version` names the version (the updates themselves: `selfUpdate*E2e.test.ts`); `/version` and
 *     `/doctor` show the bot's one read of Claude Code's version — «still being read» while the boot's slow read runs, «installed,
 *     but it gave no version» when it fails, no CLI of their own after it, and `/version` refreshes it in the background without waiting;
 *     `/doctor` opens with the facts of a bug report — the system, the install and Node, the Bot API server (this flow's fake: a
 *     custom one, by its host only), voice recognition — and names an absent OpenCode «not found», never «installed»
 *   → `/stt`: the screen next to the instance's env file (also as `/voice`) with only the engine list, Add engine and Language;
 *     the local engine on its own card (added through Add engine — with the install confirmation, and Cancel writing nothing,
 *     while the model is missing — idle and workers there only, remove from list / remove model
 *     files); a custom server added through the typed
 *     steps (an address with a login is refused and deleted, the pasted key is deleted, neither reaches a bot
 *     message or the output trace), a tap that saves, a keyboard from before a hand edit that is refused, and a
 *     slash command that ends an armed step
 *   → `/claude <text>` starts the fake agent, and the text is its first prompt (TGC-55: the json-stream start dropped it); sent again to
 *     the agent that runs, the text reaches it too, and only a bare `/claude` answers «already running»; `/login` drives the out-of-band sign-in
 *     (`claude auth login` in a pty): the URL out, the pasted code in and its
 *     message deleted, the success notice; a pending `/login` no longer swallows
 *     the topic: a stray message is answered with a waiting hint, `/esc` cancels the
 *     sign-in and the next message reaches the agent; a voice note goes through the engine chain of `stt.json`
 *     (a broken engine falls through to a working one, the transcript is echoed and reaches the agent; a chain
 *     with no usable engine names the cause; `/doctor` names the engines in order and how the last voice note ended); a second
 *     `/login` is torn down by `/quit` (its pty ends)
 *   → `/claude_mode`: a conversation whose CLI is below the lifecycle gate is
 *     refused the per-turn backend (L-D10) by the picker's tap and by the typed
 *     argument alike; the picker labels its tmux option deprecated and points to the
 *     recommended backend, as do a switch to tmux, «already» and `/status` (the pick goes
 *     back to json-stream); the picker's third option (per-turn, lifecycle plan L5), a
 *     tap persists it, `/claude` opens it, a message runs one turn and the
 *     process is stopped right after its result, the next message resumes the
 *     same conversation in a new process; asleep behind an armed usage-limit wait,
 *     `/claude <text>` wakes it and ends the wait, as typed text does, and so does `/schedule <text>`
 *
 * Nothing leaves the machine: the Bot API is on loopback, the agent and its
 * `auth` subcommands are fakes. Everything the test starts is stopped in `after`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { t } from '../i18n';
import { getDoctorSystemLine } from '../utils/doctorLine';
import { detectHostSystem, readHostSystemFacts } from '../utils/hostSystem';
import { FakeSpeechEngine } from './telegramE2e/fakeSpeechEngine';
import { FakeTelegram, generalTopicThreadId, type FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { TopicDriver } from './telegramE2e/topicDriver';
import { assertOnceSaved, computeResetsAtIso, restartCharnessWithState } from './e2e/fallbackFlowKit';
import { createClaudeProfileLayout } from '../utils/claudeProfiles';
import { writeIntoRunningInstance } from './e2e/runningInstanceWriteKit';
import { getSttPaths } from '../stt/sttInstall';
import { enDict } from '../i18n/en';
import { defaultLocale, getKeyInLang, localeCodes } from '../i18n';
import { appendInstallProgress, holdInstallLock, releaseInstallLock, writeInstalledMarker } from './fixtures/sttInstallFiles';
import type { FallbackChainEntry } from '../utils/fallbackChain';
import type { ScheduleRecord } from '../scheduler/types';
import { fakeAskQuestion, fakeAskWentOnTurnText, fakeClaudeCodeVersionOverrideFileName, fakeClaudeExitFlushDelayFileName, fakeClaudeLogFileNames, fakeClaudeVersion, fakeClaudeVersionDelayFileName, fakeClaudeVersionRefusalFileName, getFlagValues, getLaunchSessionId, type FakeClaudePrompt, type FakeClaudeTurn } from './jiraE2e/fakeClaudeContract';
import {
  builtCliPath,
  createIsolatedInstanceLayout,
  exitOnSignal,
  getFlowDeadlineMs,
  getFreeFixedPort,
  getUnservedPort,
  IsolatedCharness,
  listTmuxSessions,
  readJsonLines,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeInstanceEnvFile,
  type IsolatedInstanceLayout,
} from './e2e/isolatedCharness';
import { getTelegramFlowTestTimingsEnv } from './telegramE2e/telegramFlowTimings';
import { claudeJsonStreamUsageLogPrefix } from '../adapters/claudeJsonStreamAdapter';
import type { TopicChoices } from '../topicChoices';
import { checkIsProcessAlive } from './recordedProcess';

/** The repo's placeholder group and a topic in it; the operator is its creator. */
const group = { id: -1001111111111, title: 'ExampleGroup' };
const topicThreadId = 111;
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
/** Not a Telegram token: the fake Bot API accepts any `/bot<token>/` path, and the real host is never contacted. */
const fakeBotToken = '1000000001:fake-token-for-the-loopback-bot-api';
const projectFolder = 'proj';
/** The boot's last line before `bot.launch`, which resolves only when polling stops. */
const launchLine = 'Launching Telegraf bot (long polling';
const threadKeyString = `${group.id}:${topicThreadId}`;
/** The second Claude account of the `/limits_autoswitch` step, and the OpenCode model its list starts with. */
const limitsAccount = 'work';
const limitsOpenCodeRung: FallbackChainEntry = { backend: 'opencode', providerId: 'openai', modelId: 'gpt-5' };
const handoverNote = 'The conversation context will be handed over in compacted form.';

const bootTimeoutMs = 60 * 1000;
const replyTimeoutMs = 20 * 1000;
/** A session start through the fake agent. */
const agentStartTimeoutMs = 60 * 1000;
const stopTimeoutMs = 20 * 1000;

/** The code the operator pastes into the sign-in, and the sign-in link the fake CLI prints. */
const pastedLoginCode = 'fake-oauth-code-4711';
const fakeLoginUrl = 'https://claude.example.test/oauth/authorize?code=true';
/** What the operator pastes into the `/stt` key step; plausible for the key check, and found nowhere afterwards. */
const pastedSpeechKey = 'sk-e2e-speech-key-4711-abcdefgh';
/** The login in an address the operator mistakenly types; refused, deleted and kept out of the trace. */
const addressLogin = 'op:pw-4711';
/** A Groq-shaped key for the step a slash command interrupts. */
const strayGroqKey = 'gsk_e2eStrayKey1234567890';
/** What the fake speech engine "recognises": a `KEY-n` label the fake agent records, then a mode and words. */
const voiceTurnLabel = 'VOICE-1';
const voiceTranscript = `${voiceTurnLabel} [fake:answer] remember the milk`;
const voiceFileId = 'voice-e2e-1';
const voiceFileBytes = 2048;
const voiceDurationSeconds = 3;
/** What the flaky engine recognises on its second try; a first reply is a 503. */
const retriedTranscript = 'second try works';
const redactedKeyTraceMarker = '[redacted: speech engine key]';
const redactedAddressTraceMarker = '[redacted: speech engine address]';
/** The localized shortcut line under every "paste the code" prompt. */
const escToCancelHint = '/esc to cancel';
/** A `KEY-n` label the fake agent records in its turn log — names the prompt sent after a cancelled sign-in. */
const afterCancelPromptLabel = 'ESC-1';
/** The two prompts of the per-turn steps (L5): the first runs in a fresh process, the second in a resumed one. */
const perTurnPromptLabels = ['PT-1', 'PT-2'] as const;
/** The turn that ends on a usage limit and leaves the topic asleep with the wait armed, and the start command's text that takes over from it. */
const limitedPromptLabel = 'PT-3';
const takeOverTextLabel = 'PT-4';
/** The same for `/schedule <text>`. */
const limitedAgainPromptLabel = 'PT-5';
const scheduleTextLabel = 'PT-6';
const slowQuitPromptLabel = 'QUIT-1';
/** How long after the stop signal the fake process leaves: far longer than the Bot API round trip of the reply to `/quit`. */
const slowProcessExitMs = 1500;
/** The prompts of the per-turn pick on an OLD CLI: a fresh start whose process must survive its turn, then a resume through the ensure that must keep the pick. */
const perTurnOldCliPromptLabels = ['PT-0', 'PT-3'] as const;
/** A per-turn stop follows the result at once — far inside the 55-minute idle window, which is not shortened here. */
const perTurnStopTimeoutMs = 15 * 1000;
/** A command whose reply is fixed and changes nothing: a barrier — the bot answers it after everything it was doing. */
const barrierCommand = '/timezone Not/AZone';
const perTurnAdapterName = 'claude-per-turn';
/** The one-line deprecation hint of the tmux backend (English), with the recommended backend it names. */
const tmuxDeprecatedHintPattern = /The tmux backend is deprecated: it is frozen and no longer developed\. Recommended: ⚡ JSON-stream\./;
/** The last Claude Code version WITHOUT the background-task list: a conversation that ran on it is refused per-turn (L-D10). */
const belowGateClaudeCodeVersion = '2.1.286';
/** How late the boot's version read answers: past the 2 s `/version` and `/doctor` wait for it, within the read's own 20 s. */
const bootVersionReadDelayMs = 14_000;
/** How late `/version`'s background refresh answers: far longer than a reply that does not wait for it takes. */
const refreshVersionReadDelayMs = 10_000;
/** The prompt that makes the old-version process report its version (the fake reports it on the first turn's `init`). */
const belowGatePromptLabel = 'OLD-1';
const minAutoStopClaudeCodeVersion = '2.1.287';

/**
 * A stand-in for the `claude auth …` subcommands (the agent itself is the standard fake). `auth login` prints the
 * sign-in link and the "paste the code" prompt, then waits for the code on its terminal; `auth status --json` says
 * "logged in" once a code was entered. It records its pid, so the test can see a torn-down login end.
 */
const fakeClaudeAuthSource = `
const fs = require('fs');
const stateDir = process.env.FAKE_AUTH_STATE_DIR;
const [, , command, action] = process.argv;
if (command === 'auth' && action === 'status') {
  process.stdout.write(JSON.stringify({ loggedIn: fs.existsSync(stateDir + '/logged-in') }) + '\\n');
} else if (command === 'auth' && action === 'login') {
  fs.writeFileSync(stateDir + '/login.pid', String(process.pid));
  process.stdout.write('Opening browser to sign in...\\n');
  process.stdout.write('If the browser did not open, visit: ${fakeLoginUrl}\\n\\n');
  process.stdout.write('Paste code here if prompted > ');
  process.stdin.setEncoding('utf8');
  process.stdin.once('data', (line) => {
    fs.writeFileSync(stateDir + '/code.txt', line.trim());
    fs.writeFileSync(stateDir + '/logged-in', '1');
    process.exit(0);
  });
} else {
  process.exit(2);
}
`;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;
let defaultTmuxSessionsBefore: string[] = [];
let authStateDir = '';
/** Where {@link writeClaudeLauncherWithAuth} puts the `CLAUDE_BIN` the instance runs, inside its HOME: `/doctor` names it in a hint. */
const claudeLauncherHomePath = 'claude-with-auth';
let topic: TopicDriver;
let general: TopicDriver;
/** The speech engines the voice steps talk to: one that answers, one that always fails, one that fails once. */
let workingSpeechEngine: FakeSpeechEngine;
let brokenSpeechEngine: FakeSpeechEngine;
let flakySpeechEngine: FakeSpeechEngine;
let workingSpeechUrl = '';
/** The fake Bot API's root, which the instance gets as `TELEGRAM_API_ROOT`. */
let fakeBotApiRoot = '';
let brokenSpeechUrl = '';
let flakySpeechUrl = '';

function getLayout(): IsolatedInstanceLayout {
  if (!layout) throw new Error('the instance layout is not created yet');
  return layout;
}

function getCharness(): IsolatedCharness {
  if (!charness) throw new Error('charness is not started yet');
  return charness;
}

/**
 * The standard fake agent behind `claude`, with `claude auth …` answered by {@link fakeClaudeAuthSource}. The launcher lives in the
 * instance's HOME, as an npm-global Claude Code does: `/doctor` must name it as `~/…`, never with the home folder spelled out.
 */
function writeClaudeLauncherWithAuth(instance: IsolatedInstanceLayout): string {
  const standardLauncher = writeFakeClaudeLauncher(instance, null);
  authStateDir = path.join(instance.testRoot, 'fake-auth-state');
  fs.mkdirSync(authStateDir);
  const authScriptPath = path.join(instance.binDir, 'fakeClaudeAuth.js');
  fs.writeFileSync(authScriptPath, fakeClaudeAuthSource);
  const launcherPath = path.join(instance.instanceHome, claudeLauncherHomePath);
  fs.writeFileSync(launcherPath, [
    '#!/bin/sh',
    'if [ "$1" = "auth" ]; then',
    `  export FAKE_AUTH_STATE_DIR='${authStateDir}'`,
    `  exec '${process.execPath}' '${authScriptPath}' "$@"`,
    'fi',
    `exec '${standardLauncher}' "$@"`,
    '',
  ].join('\n'), { mode: 0o755 });
  return launcherPath;
}

/** A launch the fake agent recorded (`launches.jsonl`): its argv and pid. */
interface FakeLaunch {
  argv: string[];
  isSessionLaunch: boolean;
  pid: number;
}

function getSessionLaunches(): FakeLaunch[] {
  return readJsonLines<FakeLaunch>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.launches)).filter((launch) => launch.isSessionLaunch);
}

/** How many times the fake `claude` was asked `--version` so far (each is one CLI process). */
function countVersionCalls(): number {
  return readJsonLines<FakeLaunch>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.launches)).filter((launch) => launch.argv.length === 1 && launch.argv[0] === '--version').length;
}

/**
 * Send `command` until its reply's Claude line no longer reads `readingText` («still being read»), within `replyTimeoutMs`:
 * the line comes from a version read the command joins or starts and waits for only 2 s, and on a loaded runner a fresh fake
 * `--version` (a new node process) can take longer. A reply while the read runs starts no second read.
 */
async function sendUntilClaudeLineSettles(command: string, replyMarker: string, readingText: string): Promise<FakeTelegramMessage> {
  const deadline = Date.now() + replyTimeoutMs;
  let reply = await topic.sendAndAwaitReply(command, replyMarker);
  while (reply.text.includes(readingText) && Date.now() < deadline) {
    reply = await topic.sendAndAwaitReply(command, replyMarker);
  }
  return reply;
}

/** The fake answers `--version` after this long while the flow keeps the delay file (`fakeClaudeVersionDelayFileName`). */
function writeVersionDelay(delayMs: number): string {
  const delayPath = path.join(getLayout().fakeStateDir, fakeClaudeVersionDelayFileName);
  fs.writeFileSync(delayPath, delayMs.toString());
  return delayPath;
}

/** The last session launch the process `pid` was started by. */
function getSessionLaunchOf(pid: number): FakeLaunch | undefined {
  return getSessionLaunches().filter((launch) => launch.pid === pid).at(-1);
}

/** The folders of the instance's PATH besides its own bin folder (`getIsolatedPath`): an OpenCode there is visible to it. */
const isolatedSystemBinDirs = ['/usr/local/bin', '/usr/bin', '/bin'];

/** The WORK_ROOT folder inside the instance's HOME: `/doctor` must show it as `~/…`. */
const workRootHomePath = 'work';

/** WORK_ROOT inside the instance's HOME, as `~/projects` is on an operator's machine, with the flow's project folder in it. */
function createWorkRootInHome(instance: IsolatedInstanceLayout): string {
  const workRoot = path.join(instance.instanceHome, workRootHomePath);
  fs.mkdirSync(path.join(workRoot, projectFolder), { recursive: true });
  return workRoot;
}

/** The line of `text` that starts with `prefix`, or `''`. */
function findLineStartingWith(text: string, prefix: string): string {
  return text.split('\n').find((line) => line.startsWith(prefix)) ?? '';
}

/**
 * The facts `/doctor` opens with, as this flow's instance has them: the machine it runs on (read here the same way; the instance
 * starts with a clean environment, so without `WSL_DISTRO_NAME`), a git checkout on this Node, the fake Bot API by its host and
 * port, no voice settings yet, WORK_ROOT (inside its HOME) as `~/work` — and no OpenCode on its PATH, which reads «not found», never
 * «installed».
 */
function assertDoctorFacts(doctorText: string): void {
  const [, facts] = doctorText.split('\n\n');
  const systemLine = getDoctorSystemLine(detectHostSystem({ ...readHostSystemFacts(), wslDistroName: undefined }), t);
  assert.equal(facts.split('\n')[0], systemLine, `the system line first:\n${doctorText}`);
  const installLine = findLineStartingWith(facts, '📦 Charness ');
  assert.ok(installLine.includes(' · git') && installLine.endsWith(` · Node ${process.version}`), `the install line: a git checkout on this Node:\n${doctorText}`);
  const botApiLine = `📡 Telegram Bot API: custom server (${new URL(fakeBotApiRoot).host})`;
  assert.ok(facts.includes(botApiLine), `the fake Bot API by its host:\n${doctorText}`);
  assert.ok(!doctorText.includes(fakeBotToken), 'no token in /doctor');
  assert.ok(facts.includes('🎙 Voice recognition: no engines set up'), `no voice settings yet:\n${doctorText}`);
  const workRootLine = enDict['doctor.ok'].replace('{label}', enDict['doctor.workroot_subdirs'].replace('{workRoot}', `~/${workRootHomePath}`).replace('{count}', '1'));
  assert.ok(doctorText.includes(workRootLine), `WORK_ROOT in the home reads ~/…:\n${doctorText}`);
  assert.ok(!doctorText.includes(getLayout().instanceHome), `no home folder spelled out:\n${doctorText}`);
  assert.ok(!facts.includes('Last voice note'), 'no voice note yet');
  if (isolatedSystemBinDirs.some((directory) => fs.existsSync(path.join(directory, 'opencode')))) return;
  const openCodeMissingLine = enDict['doctor.warn'].replace('{label}', enDict['doctor.opencodeCliLabel']).replace('{hint}', enDict['doctor.cli_missing']);
  assert.ok(doctorText.includes(openCodeMissingLine), `an absent OpenCode is «not found»:\n${doctorText}`);
  assert.ok(!doctorText.includes('opencode CLI installed'), 'not «installed» and «not found» in one line');
}

/** The slice of the bot's `state.json` the steps read. */
interface PersistedStateSlice {
  schedules?: Record<string, ScheduleRecord>;
  topicChoices?: Record<string, TopicChoices>;
  agents?: Record<string, { name?: string; claudeSessionId?: string; jsonStreamTail?: { claudeCodeVersion?: string } }>;
  /** The armed retries: a usage-limit wait is one. */
  apiRetries?: Record<string, { kind?: string }>;
  fallbackChain?: FallbackChainEntry[];
  /** The topic message a running local-engine install reports into; present from the moment a `/stt` tap starts one. */
  sttInstallProgress?: { threadKey: string; messageId: number };
}

function readPersistedState(): PersistedStateSlice {
  return JSON.parse(fs.readFileSync(path.join(getLayout().dataDir, 'state.json'), 'utf8'));
}

function readPersistedTopicPrefs(): TopicChoices | undefined {
  return readPersistedState().topicChoices?.[threadKeyString];
}

/** The fake agent's turns whose text carried `label`. */
function getAgentTurns(label: string): FakeClaudeTurn[] {
  return readJsonLines<FakeClaudeTurn>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.turns)).filter((turn) => turn.issueKey === label);
}

/** The user messages the fake agent read that carried `label`, with their whole text. */
function getAgentPrompts(label: string): FakeClaudePrompt[] {
  return readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).filter((prompt) => prompt.issueKey === label);
}

/** The topic's armed retry as the state file has it now. */
function readLimitWait(): { kind?: string } | undefined {
  return readPersistedState().apiRetries?.[threadKeyString];
}

/** A turn of the per-turn topic ends on a usage limit days ahead: resolves once the wait is armed and the process is gone. */
async function armLimitWaitAsleep(label: string): Promise<void> {
  fakeTelegram.pushOperatorMessage(topicThreadId, `${label} [fake:usage-limit-once] [limit-resets:${computeResetsAtIso(2)}] carry on`);
  await getCharness().waitFor('the usage-limit wait to be armed', agentStartTimeoutMs, () => readLimitWait()?.kind === 'usageLimit');
  const [limitedTurn] = getAgentTurns(label);
  await getCharness().waitFor('the limited process stopped after its turn', perTurnStopTimeoutMs, () => !checkIsProcessAlive(limitedTurn.pid));
}

/** The label of the text typed with `/claude` (TGC-55): the fake agent reads it as its first prompt. */
const startTextLabel = 'START-55';
/** The label of the text typed with `/claude` while the agent runs (TGC-55). */
const awakeTextLabel = 'AWAKE-55';
/** What a start command answers when the agent runs already and there is no text to send. */
const alreadyRunningText = 'is already running here';

function readLoginPid(): number {
  return Number(fs.readFileSync(path.join(authStateDir, 'login.pid'), 'utf8'));
}

/** `stt.json` sits beside the instance's env file (the symlink-free case of the config location). */
/** `settings.json` sits beside the instance's env file, like `stt.json`. */
function getInstanceSettingsFilePath(): string {
  return path.join(path.dirname(getLayout().envFile), 'settings.json');
}

function getSttConfigFilePath(): string {
  return path.join(path.dirname(getLayout().envFile), 'stt.json');
}

/** The slice of `stt.json` the steps read and a hand edit changes. */
interface SttFileSlice {
  language?: string | null;
  engines: Array<{ id: string; kind: string; url?: string; apiKey?: string; isDisabled?: boolean }>;
  /** Only what differs from the defaults is stored. */
  gigaam?: { idleMinutes?: number; workers?: number };
}

function readSttFile(): SttFileSlice {
  return JSON.parse(fs.readFileSync(getSttConfigFilePath(), 'utf8'));
}

/** A hand edit the way an editor saves it: a new file renamed over the old, so the bot's change stamp moves. */
function writeSttFileByHand(file: SttFileSlice): void {
  const tempPath = `${getSttConfigFilePath()}.by-hand`;
  fs.writeFileSync(tempPath, `${JSON.stringify(file, null, 2)}\n`);
  fs.renameSync(tempPath, getSttConfigFilePath());
}

/**
 * Nothing started a local-engine install: no job holds the lock or wrote progress, and no message is remembered as its
 * report. All three change the moment an install starts (the log only says so when it ENDS, minutes later).
 */
function assertNoInstallStarted(): void {
  const paths = getSttPaths(getLayout().dataDir);
  assert.equal(fs.existsSync(paths.lockDir), false, 'no install job holds the lock');
  assert.equal(fs.existsSync(paths.progressFile), false, 'no install job wrote progress');
  assert.equal(readPersistedState().sttInstallProgress, undefined, 'no install message is remembered');
}

/** Everything the output trace has recorded so far (the hourly buckets and their rollovers). */
function readOutputTrace(): string {
  return fs.readdirSync(getLayout().dataDir)
    .filter((name) => /^output-trace-\d+\.jsonl(\.1)?$/.test(name))
    .map((name) => fs.readFileSync(path.join(getLayout().dataDir, name), 'utf8'))
    .join('');
}

/** The callback data on `message`'s keyboard that starts with `prefix` (a `/stt` button without its revision). */
function findButtonData(message: FakeTelegramMessage, prefix: string): string {
  const data = topic.getKeyboardData(message).flat().find((candidate) => candidate.startsWith(prefix));
  assert.ok(data, `a button "${prefix}…" on the keyboard: ${JSON.stringify(topic.getKeyboardData(message))}`);
  return data;
}

/** The command names in the menu the bot published (`setMyCommands`), across all its calls. */
function listMenuCommandNames(): string[] {
  return fakeTelegram.listCalls('setMyCommands').flatMap((call) => {
    const { commands } = call.payload;
    return Array.isArray(commands) ? commands.flatMap((entry) => (typeof entry?.command === 'string' ? [entry.command] : [])) : [];
  });
}

/** Tap the `/stt` button whose data starts with `prefix`. */
async function tapButton(message: FakeTelegramMessage, prefix: string): Promise<string> {
  return topic.tapAndAwaitAnswer(message, findButtonData(message, prefix));
}

function removeInstanceSync(): void {
  removeIsolatedInstanceSync(layout, charness);
}

describe('Telegram commands end to end: built charness, fake Bot API', () => {
  before(async () => {
    if (!fs.existsSync(builtCliPath)) throw new Error('Built CLI is missing. Run `yarn build` before `yarn test`.');
    layout = createIsolatedInstanceLayout('charness-cmd-', [projectFolder], getFlowDeadlineMs());
    defaultTmuxSessionsBefore = listTmuxSessions([]);

    process.on('exit', removeInstanceSync);
    process.once('SIGINT', exitOnSignal);
    process.once('SIGTERM', exitOnSignal);

    workingSpeechEngine = new FakeSpeechEngine(() => ({ status: 200, text: voiceTranscript }));
    brokenSpeechEngine = new FakeSpeechEngine(() => ({ status: 500, body: '{"error":"the engine is down"}' }));
    flakySpeechEngine = new FakeSpeechEngine((requestIndex) => (requestIndex === 0 ? { status: 503, body: '{"error":"busy"}' } : { status: 200, text: retriedTranscript }));
    workingSpeechUrl = await workingSpeechEngine.start();
    brokenSpeechUrl = await brokenSpeechEngine.start();
    flakySpeechUrl = await flakySpeechEngine.start();
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    topic = new TopicDriver(fakeTelegram, getCharness, topicThreadId, replyTimeoutMs);
    general = new TopicDriver(fakeTelegram, getCharness, generalTopicThreadId, replyTimeoutMs);
    fakeBotApiRoot = await fakeTelegram.start();
    writeInstanceEnvFile(layout, {
      TELEGRAM_BOT_TOKEN: fakeBotToken,
      TELEGRAM_API_ROOT: fakeBotApiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: createWorkRootInHome(layout),
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeClaudeLauncherWithAuth(layout),
      // A free port nothing listens on: the boot's OpenCode pre-start finds no server and no binary, and gives up.
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      // Counts as not set (TGC-137): the bot runs in the machine's own zone, as it would without the line.
      TZ: '',
      ...getTelegramFlowTestTimingsEnv(),
    });
  });

  after(async () => {
    await charness?.stop();
    removeInstanceSync();
    await fakeTelegram?.stop();
    await workingSpeechEngine?.stop();
    await brokenSpeechEngine?.stop();
    await flakySpeechEngine?.stop();
    process.off('exit', removeInstanceSync);
    process.off('SIGINT', exitOnSignal);
    process.off('SIGTERM', exitOnSignal);
    assert.deepEqual(listTmuxSessions([]), defaultTmuxSessionsBefore, 'the default tmux server was not touched');
  });

  it('boots Telegram-only against the fake Bot API and binds the topic to a folder; /version and /doctor say a slow version read is still running, then that the CLI gave no version', async () => {
    // The boot's own read of Claude Code's version ends only after this long (within the read's 20 s), and then without a
    // version: the commands below wait for it briefly and say it is being read — they neither hang on it nor call the CLI missing.
    const delayPath = writeVersionDelay(bootVersionReadDelayMs);
    const refusalPath = path.join(getLayout().fakeStateDir, fakeClaudeVersionRefusalFileName);
    fs.writeFileSync(refusalPath, '');
    try {
      charness = new IsolatedCharness(getLayout());
      const pollsBefore = fakeTelegram.listCalls('getUpdates').length;
      await charness.start(bootTimeoutMs, (runOutput) => runOutput.includes(launchLine) && fakeTelegram.listCalls('getUpdates').length > pollsBefore);
      const version = await topic.sendAndAwaitReply('/version', 'Charness');
      assert.ok(version.text.includes(`claude: ${enDict['version.reading']}`), `the read is still running:\n${version.text}`);
      const doctor = await topic.sendAndAwaitReply('/doctor', 'Charness Doctor');
      const readingLine = enDict['doctor.warn'].replace('{label}', enDict['doctor.claudeCliLabel']).replace('{hint}', enDict['doctor.cli_version_reading']);
      assert.ok(doctor.text.includes(readingLine), `neither installed nor missing yet:\n${doctor.text}`);
      assert.equal(countVersionCalls(), 1, 'both joined the boot\'s read: no CLI of their own');
      assertDoctorFacts(doctor.text);

      // The CLI is there but gives no version. A failed read is not kept: once the boot's read ended so, /doctor starts a read of
      // its own (refused at once now the delay is gone) and says the CLI gave no version, with the reason and the binary the
      // bot runs — never «not found in PATH».
      fs.rmSync(delayPath, { force: true });
      await getCharness().waitFor('the boot\'s read to end without a version', bootVersionReadDelayMs + replyTimeoutMs, () => getCharness().output.includes('--version` gave no version: exit 1'));
      const silentDoctor = await sendUntilClaudeLineSettles('/doctor', 'Charness Doctor', readingLine);
      // The binary named with its home as `~`: a reply pasted into a bug report carries no home folder (the OS user's name).
      const silentHint = enDict['doctor.cli_version_unreadable'].replace('{reason}', 'exit 1').replace('{binary}', `~/${claudeLauncherHomePath}`);
      const silentLine = enDict['doctor.warn'].replace('{label}', enDict['doctor.claudeCliLabel']).replace('{hint}', silentHint);
      assert.ok(silentDoctor.text.includes(silentLine), `installed, but silent about its version:\n${silentDoctor.text}`);
      const claudeMissingLine = enDict['doctor.warn'].replace('{label}', enDict['doctor.claudeCliLabel']).replace('{hint}', enDict['doctor.cli_missing']);
      assert.ok(!silentDoctor.text.includes(claudeMissingLine), 'Claude Code is not called missing');
      assert.ok(!silentDoctor.text.includes(getLayout().instanceHome), `no home folder spelled out:\n${silentDoctor.text}`);
    } finally {
      fs.rmSync(delayPath, { force: true });
      fs.rmSync(refusalPath, { force: true });
    }
    const version = await sendUntilClaudeLineSettles('/version', 'Charness', `claude: ${enDict['version.reading']}`);
    assert.ok(version.text.includes(`claude: ${fakeClaudeVersion}`), `once the CLI answers, it is read again:\n${version.text}`);
    await topic.sendAndAwaitReply(`/bind ${projectFolder}`, `Bound to \`${projectFolder}\``);
  });

  it('started with an empty TZ, `/timezone` and `/status` answer with the machine\'s own zone, not with an error (TGC-137)', async () => {
    assert.ok(getCharness().output.includes('TZ="" names no time zone: it counts as not set'), 'the log says that the empty TZ is passed over');
    const machineZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
    await topic.sendAndAwaitReply('/timezone', `🌍 Timezone: ${machineZone}\nNow: `);
    await topic.sendAndAwaitReply('/status', `🌍 Timezone: ${machineZone} — now `);
  });

  it('startup publishes the compaction timer and Claude window in the default and localized command menus', async () => {
    // Translated menus are registered in the background after the default menu.
    await getCharness().waitFor('all startup menus', replyTimeoutMs, () => fakeTelegram.listCalls('setMyCommands').length >= localeCodes.length);
    const menus = new Map(fakeTelegram.listCalls('setMyCommands').map(({ payload }) => [payload.language_code, payload.commands]));
    const defaultCommands = menus.get(undefined);
    assert.ok(Array.isArray(defaultCommands), 'missing default menu');
    for (const locale of localeCodes) {
      const commands = menus.get(locale === defaultLocale ? undefined : locale);
      assert.ok(Array.isArray(commands), `missing menu for ${locale}`);
      assert.deepEqual(commands.map((item) => item.command), defaultCommands.map((item) => item.command), locale);
      const entry = commands.find((item) => item.command === 'compact_on_idle');
      assert.equal(entry?.description, `🧹 ${getKeyInLang(locale, 'compactOnIdle.commandDescription')}`, locale);
    }
  });

  // ── /reminders ───────────────────────────────────────────────────────

  it('/reminders opens the hub: an empty list offers Add and Close', async () => {
    const hub = await topic.sendAndAwaitReply('/reminders', 'No reminders yet.');
    assert.deepEqual(topic.getKeyboardData(hub), [['rmadd'], ['rmclose']]);
  });

  it('the wizard walks its four steps; the typed text creates a bot-local reminder', async () => {
    const screen = await topic.waitForMessage('the hub', (message) => message.text.includes('No reminders yet.'));
    await topic.tapAndAwaitAnswer(screen, 'rmadd');
    await topic.waitForMessageText('step 1', screen, (text) => text.includes('STEP 1/4 · How often?'));
    const onceCallback = topic.getKeyboardData(screen)[0][0];
    assert.match(onceCallback, /^rw_[a-z0-9]+_r_0$/);

    await topic.tapAndAwaitAnswer(screen, onceCallback);
    await topic.waitForMessageText('step 2', screen, (text) => text.includes('STEP 2/4 · Which day?'));
    const tomorrowCallback = topic.getKeyboardData(screen)[0][1];
    await topic.tapAndAwaitAnswer(screen, tomorrowCallback);
    await topic.waitForMessageText('step 3', screen, (text) => text.includes('STEP 3/4 · At what time?'));
    const nineCallback = topic.getKeyboardData(screen)[0][0];
    await topic.tapAndAwaitAnswer(screen, nineCallback);
    await topic.waitForMessageText('step 4', screen, (text) => text.includes('STEP 4/4 · Send the reminder text'));
    assert.match(screen.text, /Time: 09:00/);

    fakeTelegram.pushOperatorMessage(topicThreadId, 'drink water');
    await topic.waitForMessageText('the created screen', screen, (text) => text.includes('✅ Reminder created'));
    assert.match(screen.text, /Text: "drink water"/);

    // The bot writes state.json a moment after it changed it.
    await getCharness().waitFor('the reminder persisted', replyTimeoutMs, () => Object.keys(readPersistedState().schedules ?? {}).length > 0);
    const schedules = Object.values(readPersistedState().schedules ?? {});
    assert.equal(schedules.length, 1);
    assert.equal(schedules[0].deliveryKind, 'reminder', 'a bot-local reminder, never an agent-prompt job');
    assert.equal(schedules[0].threadKey, threadKeyString);
    assert.equal(schedules[0].prompt, 'drink water');
  });

  it('the hub counts the reminder; its list row opens a card, whose Delete removes it', async () => {
    const hub = await topic.sendAndAwaitReply('/reminders', 'Active: 1');
    assert.deepEqual(topic.getKeyboardData(hub), [['rmadd', 'rmlp_0'], ['rmclose']]);

    await topic.tapAndAwaitAnswer(hub, 'rmlp_0');
    await getCharness().waitFor('the list', replyTimeoutMs, () => topic.getKeyboardData(hub).flat().some((data) => /^rmc_\d+$/.test(data)));
    const cardCallback = topic.getKeyboardData(hub).flat().find((data) => /^rmc_\d+$/.test(data));
    assert.ok(cardCallback, 'the list has a row per reminder');
    assert.ok(topic.getKeyboardLabels(hub).flat().some((label) => label.includes('drink water')), 'the row names the reminder');

    await topic.tapAndAwaitAnswer(hub, cardCallback);
    await getCharness().waitFor('the card', replyTimeoutMs, () => topic.getKeyboardData(hub).flat().some((data) => /^rmdel_/.test(data)));
    assert.match(hub.text, /drink water/);
    const deleteCallback = topic.getKeyboardData(hub).flat().find((data) => /^rmdel_/.test(data));
    assert.ok(deleteCallback, 'the card offers Delete');

    await topic.tapAndAwaitAnswer(hub, deleteCallback);
    await getCharness().waitFor('the reminder removed from the state', replyTimeoutMs, () => Object.keys(readPersistedState().schedules ?? {}).length === 0);
    assert.ok(fakeTelegram.callbackAnswers.includes('🗑 Deleted'), 'the delete tap was answered');
  });

  it('a command typed while a wizard is open retires the wizard', async () => {
    const hub = await topic.sendAndAwaitReply('/reminders', 'No reminders yet.');
    await topic.tapAndAwaitAnswer(hub, 'rmadd');
    await topic.waitForMessageText('the wizard', hub, (text) => text.includes('STEP 1/4'));
    await topic.sendAndAwaitReply('/thinking', 'Current thinking mode');
    await topic.waitForMessageText('the wizard retired', hub, (text) => text.includes('✕ Cancelled'));
  });

  // ── display modes ────────────────────────────────────────────────────

  for (const family of [
    { command: '/thinking', header: 'Current thinking mode: minimal', prefix: 'think', answer: 'Thinking: full' },
    { command: '/tool_results', header: 'Current tool-results mode: minimal', prefix: 'toolres', answer: 'Tool results: full' },
    { command: '/subagent', header: 'Current sub-agent mode: minimal', prefix: 'subag', answer: 'Sub-agents: full' },
  ]) {
    it(`${family.command} shows a picker; a tap on «full» persists it and moves the ✓`, async () => {
      const picker = await topic.sendAndAwaitReply(family.command, family.header);
      assert.deepEqual(topic.getKeyboardData(picker), [[`${family.prefix}_minimal`, `${family.prefix}_short`, `${family.prefix}_full`]]);
      assert.deepEqual(topic.getKeyboardLabels(picker), [['minimal ✓', 'short', 'full']]);

      const answer = await topic.tapAndAwaitAnswer(picker, `${family.prefix}_full`);
      assert.equal(answer, family.answer);
      await topic.waitForMessageText('the picker re-rendered', picker, () => topic.getKeyboardLabels(picker)[0]?.[2] === 'full ✓');
      assert.deepEqual(topic.getKeyboardLabels(picker), [['minimal', 'short', 'full ✓']]);
    });
  }

  it('the display modes are persisted per topic', async () => {
    await getCharness().waitFor('the modes persisted', replyTimeoutMs, () => {
      const prefs = readPersistedTopicPrefs();
      return prefs?.thinking === 'full' && prefs?.toolResults === 'full' && prefs?.subagent === 'full';
    });
  });

  it('the typed forms set a mode and reject an unknown word', async () => {
    await topic.sendAndAwaitReply('/thinking short', '✅ Thinking mode: short');
    await topic.sendAndAwaitReply('/tool_results short', '✅ Tool-results mode: short');
    await topic.sendAndAwaitReply('/subagent short', '✅ Sub-agent mode: short');
    await topic.sendAndAwaitReply('/thinking loud', 'Mode «loud» is not valid');
    await getCharness().waitFor('the typed modes persisted', replyTimeoutMs, () => {
      const prefs = readPersistedTopicPrefs();
      return prefs?.thinking === 'short' && prefs?.toolResults === 'short' && prefs?.subagent === 'short';
    });
  });

  // ── /model (/effort: effortDefaultE2e.test.ts) ──────────────────────────

  it('/model lists the agent\'s models; with no agent running a tap and a typed number are kept for the next start', async () => {
    const picker = await topic.sendAndAwaitReply('/model', 'Claude Code (stream) — 4 models');
    assert.match(picker.text, /1\. fable\n2\. opus\n3\. sonnet\n4\. haiku/);
    assert.deepEqual(topic.getKeyboardData(picker), [['mdl_0_0'], ['mdl_0_1'], ['mdl_0_2'], ['mdl_0_3'], ['mdsame']]);

    const tapAnswer = await topic.tapAndAwaitAnswer(picker, 'mdl_0_1');
    assert.match(tapAnswer, /opus/);
    // A pick takes the numbers away with it: the list is opened again for the typed one.
    await topic.sendAndAwaitReply('/model', 'Claude Code (stream) — 4 models');
    await topic.sendAndAwaitReply('/model 3', 'Model saved: sonnet — applies on next agent start.');
    // Back to General's, so the later steps start their agents as before.
    assert.equal(await topic.tapAndAwaitAnswer(picker, 'mdsame'), 'As in General');
  });

  // ── /connect /disconnect ─────────────────────────────────────────────

  it('/connect refuses an invalid provider id; /disconnect says there is nothing to disconnect', async () => {
    await topic.sendAndAwaitReply('/connect bad!id', 'Invalid provider id «bad!id»');
    await topic.sendAndAwaitReply('/disconnect', 'No providers to disconnect.');
  });

  // ── /quitall ─────────────────────────────────────────────────────────

  it('/quitall in a topic is refused with its own spelling, the one the menu lists; the hyphenated form is not offered', async () => {
    const refusal = await topic.sendAndAwaitReply('/quitall', 'only available in the General topic');
    assert.match(refusal.text, /^\/quitall /, 'the refusal names the command as it must be typed');
    assert.doesNotMatch(refusal.text, /quit-all/);
    assert.ok(listMenuCommandNames().includes('quitall'), 'the menu lists /quitall');
    assert.ok(!listMenuCommandNames().includes('quit-all'), 'the menu never lists the hyphenated form');
  });

  // ── a command nobody knows ───────────────────────────────────────────

  it('a command nobody knows is answered: the old /unbind names the button that does it now, and with no agent running an unknown one is named above the hint (TGC-158)', async () => {
    const unbind = await topic.sendAndAwaitReply('/unbind', 'There is no /unbind any more');
    assert.ok(unbind.text.includes('/bind') && unbind.text.includes(enDict['bind.leave_button']), unbind.text);
    await topic.sendAndAwaitReply('/where', 'I have no command /where. All commands: /help.');
    const unknown = await topic.sendAndAwaitReply('/nosuchcommand', 'I have no command /nosuchcommand. All commands: /help.');
    assert.ok(unknown.text.includes(projectFolder), `the hint how to start an agent is still there:\n${unknown.text}`);
    await topic.sendAndAwaitReply('/Disconnect', 'No providers to disconnect.');
  });

  // ── compaction and the limit-resume switch ───────────────────────────

  it('/limits_autoswitch shows the short screen (the old /auto_continue_limits and /fallback open it too); a setting button opens its sub-menu and «OFF» there turns waiting off for the topic', async () => {
    const sources = '🔁 as in General · ⏳ as in General · 🔔 as in General';
    const screen = await topic.sendAndAwaitReply('/limits_autoswitch', sources);
    assert.match(screen.text, /^🔁 Automatic switching on a usage limit\nRuns on: .*\n🔁 as in General · ⏳ as in General · 🔔 as in General\n\n🔔 Reminders — [^\n]*\n\n🪜 No fallback models yet/);
    assert.doesNotMatch(screen.text, /How it works|Fallback models —|Wait for the reset and continue/, 'the long prose is gone: the settings are on the buttons');
    assert.ok(screen.text.length < 450, `the screen stays a few lines (${screen.text.length} characters)`);
    assert.deepEqual(topic.getKeyboardData(screen).slice(-3), [['fbk_set_asw'], ['fbk_set_wait'], ['fbk_rem_open']]);
    assert.deepEqual(topic.getKeyboardLabels(screen).slice(-3), [['🔁 Auto switch: ON'], ['⏳ Wait for reset: ON'], ['🔔 Reminders: every 1 h']], 'auto switch is ON by default');
    await topic.sendAndAwaitReply('/auto_continue_limits', sources);
    await topic.sendAndAwaitReply('/fallback', sources);
    await topic.tapAndAwaitAnswer(screen, 'fbk_set_wait');
    await topic.waitForMessageText('the setting sub-menu', screen, (text) => text === '⏳ Wait for the reset and continue');
    assert.deepEqual(topic.getKeyboardLabels(screen), [['ON'], ['OFF'], ['As in General (ON) ✓'], ['⬅️ Back']]);
    await topic.tapAndAwaitAnswer(screen, 'fbk_wait_off');
    await topic.waitForMessageText('the screen re-rendered', screen, (text) => text.includes('🔁 as in General · ⏳ set for this topic · 🔔 as in General'));
    await topic.sendAndAwaitReply('/auto_continue_limits off', 'Auto-resume after a usage limit: OFF for this topic');
    await topic.sendAndAwaitReply('/limits wait same', 'this topic follows General (ON)');
  });

  it('/limits_autoswitch asks before a rung of a backend the list does not use yet joins automatic switching: ✖️ Cancel keeps the list, ✅ Continue adds it', async (testContext) => {
    // No OpenCode catalog here to add from, so the list starts with the OpenCode rung the state holds and the other
    // backend is a second Claude account, signed in.
    writeIntoRunningInstance(getLayout(), () => createClaudeProfileLayout({ dataDir: getLayout().dataDir, name: limitsAccount, homeClaudeDir: path.join(getLayout().instanceHome, '.claude') }));
    // «Signed in» as this flow's own `claude auth status` says it (the marker, for every directory): the bot reads the CLI's word at its
    // boot — the profile scan — so a record seeded as signed in while the CLI says otherwise would be corrected to signed out.
    const signedInMarker = path.join(authStateDir, 'logged-in');
    fs.writeFileSync(signedInMarker, '1');
    testContext.after(() => fs.rmSync(signedInMarker, { force: true }));
    charness = await restartCharnessWithState(getLayout(), fakeTelegram, getCharness(), (persisted) => {
      persisted.claudeProfiles = { ...persisted.claudeProfiles, [limitsAccount]: { createdAt: new Date().toISOString(), loggedIn: true, email: 'work@example.com', subscriptionType: 'max' } };
      persisted.fallbackChain = [limitsOpenCodeRung];
    });
    const screen = await topic.sendAndAwaitReply('/limits_autoswitch', 'Runs on:');
    const waitForButton = async (description: string, pattern: RegExp): Promise<string> => {
      let found = '';
      await getCharness().waitFor(description, replyTimeoutMs, () => {
        found = topic.getKeyboardData(screen).flat().find((data) => pattern.test(data)) ?? '';
        return found !== '';
      });
      return found;
    };
    const askToAddAccount = async (modelPattern: RegExp): Promise<void> => {
      await topic.tapAndAwaitAnswer(screen, 'fbk_add');
      await topic.tapAndAwaitAnswer(screen, await waitForButton('the account step', new RegExp(`^fbk_addc_${limitsAccount}$`)));
      await topic.tapAndAwaitAnswer(screen, await waitForButton('the model step', modelPattern));
    };
    const readChain = (): FallbackChainEntry[] => readPersistedState().fallbackChain ?? [];

    // The other backend: asked first, Cancel keeps the list.
    await askToAddAccount(new RegExp(`^fbk_addcm_${limitsAccount}_-$`));
    await topic.waitForMessageText('the question', screen, (text) => text.startsWith('➕ Add'));
    assert.equal(screen.text, `➕ Add Claude · ${limitsAccount} · topic's model to the fallback list?\n${handoverNote}`);
    assert.deepEqual(topic.getKeyboardLabels(screen), [['✅ Continue', '✖️ Cancel']]);
    assert.match(topic.getKeyboardData(screen)[0][0], /^fbk_addok_[0-9a-f]{8}$/, 'the revision of the list is baked into Continue');
    assert.equal(topic.getKeyboardData(screen)[0][1], 'fbk_back');
    assert.deepEqual(readChain(), [limitsOpenCodeRung], 'nothing is added before the answer');
    await topic.tapAndAwaitAnswer(screen, 'fbk_back');
    await topic.waitForMessageText('the list back', screen, (text) => text.includes('Runs on:'));
    assert.deepEqual(readChain(), [limitsOpenCodeRung], 'Cancel changed nothing');

    // The same add, confirmed: the rung joins the list and the screen is the list again.
    await askToAddAccount(new RegExp(`^fbk_addcm_${limitsAccount}_-$`));
    await topic.waitForMessageText('the question', screen, (text) => text.startsWith('➕ Add'));
    const continueData = topic.getKeyboardData(screen)[0][0];
    assert.equal(await topic.tapAndAwaitAnswer(screen, continueData), `✅ Added: Claude · ${limitsAccount} · topic's model`);
    await getCharness().waitFor('the rung in state.json', replyTimeoutMs, () => readChain().length === 2);
    assert.deepEqual(readChain()[1], { backend: 'claude', profile: limitsAccount, model: null });
    await topic.waitForMessageText('the list re-rendered', screen, (text) => text.includes('Runs on:'));
    // The branches after it — a stale Continue, a rung of a backend already in the list, a left-out rung included
    // again — are the command's own logic over the same callback data: fallbackChainCommand.test.ts.

    await topic.sendAndAwaitReply('/limits clear', 'The list of fallback models is empty now.');
    await assertOnceSaved(() => assert.deepEqual(readChain(), []));
  });

  it('/compact says an agent session is needed; /compact_on_idle needs none — its picker and threshold work in a topic whose agent sleeps or was never started (only a plain shell is refused: compaction.test.ts)', async () => {
    await topic.sendAndAwaitReply('/compact', 'No active session. Start an agent first');
    const picker = await topic.sendAndAwaitReply('/compact_on_idle', 'Auto-compact on idle in this topic');
    assert.deepEqual(topic.getKeyboardData(picker).map((row) => row.length), [2, 3, 3, 4, 1, 4, 2, 2, 1], 'switch, two timer rows, two growth rows, cap, summary, self-review and reset');
    await topic.sendAndAwaitReply('/compact_on_idle 50k', 'waits for');
  });

  // ── /update ──────────────────────────────────────────────────────────

  it('/update in a topic is the status without buttons and says where to change it; /version names the version the bot runs', async () => {
    const status = await topic.sendAndAwaitReply('/update', 'Charness ');
    assert.match(status.text, /^Charness \d+\.\d+\.\d+ · /);
    assert.match(status.text, /Automatic updates: OFF/, 'an instance under test starts with updates off');
    assert.match(status.text, /Not checked yet\./);
    assert.match(status.text, /Change it in General\.$/);
    assert.deepEqual(topic.getKeyboardData(status), []);
    assert.ok(listMenuCommandNames().includes('update'), 'the menu lists /update');
  });

  it('/version and /doctor show the bot\'s one read of the CLI it launches; /version refreshes it in the background without waiting', async () => {
    const versionCallsBefore = countVersionCalls();
    const doctor = await topic.sendAndAwaitReply('/doctor', 'Charness Doctor');
    const claudeLine = enDict['doctor.ok'].replace('{label}', `${enDict['doctor.claudeCliLabel']} ${fakeClaudeVersion}`);
    assert.ok(doctor.text.includes(claudeLine), `the CLI is installed, with its version:\n${doctor.text}`);
    assert.equal(countVersionCalls(), versionCallsBefore, '/doctor reused the version the bot holds: no `--version` of its own');

    // The refresh /version starts answers slowly: the reply must not wait for it, and shows the version the bot holds.
    const delayPath = writeVersionDelay(refreshVersionReadDelayMs);
    try {
      const sentAt = Date.now();
      const version = await topic.sendAndAwaitReply('/version', 'Charness');
      assert.ok(Date.now() - sentAt < refreshVersionReadDelayMs, 'the reply did not wait for the refresh');
      assert.match(version.text, /^\*Charness \d+\.\d+\.\d+\*\n/, 'the first line names the version the bot runs');
      assert.ok(version.text.includes(`claude: ${fakeClaudeVersion}`), `the version the bot holds:\n${version.text}`);
      await getCharness().waitFor('the background refresh of the version', replyTimeoutMs, () => countVersionCalls() === versionCallsBefore + 1);
    } finally {
      fs.rmSync(delayPath, { force: true });
    }
  });

  it('a write form typed in a topic changes nothing and says where to change it', async () => {
    const before = fs.readFileSync(getInstanceSettingsFilePath(), 'utf8');
    await topic.sendAndAwaitReply('/update notify', 'Change it in General.');
    assert.equal(fs.readFileSync(getInstanceSettingsFilePath(), 'utf8'), before);
  });

  it('/update in General carries the controls; a mode tap writes settings.json and re-renders its own message, the typed forms do the same, a hand edit shows on the next render', async () => {
    const screen = await general.sendAndAwaitReply('/update', 'Automatic updates: OFF');
    assert.deepEqual(general.getKeyboardData(screen).flat(), ['upd_mode_on', 'upd_mode_notify', 'upd_mode_off', 'upd_notes_off', 'upd_check']);
    assert.deepEqual(general.getKeyboardLabels(screen)[0], ['Automatic', 'Notify only', '✓ Off']);

    const toast = await general.tapAndAwaitAnswer(screen, 'upd_mode_notify');
    assert.equal(toast, '✅ Automatic updates: notify only.');
    assert.deepEqual(JSON.parse(fs.readFileSync(getInstanceSettingsFilePath(), 'utf8')), { autoUpdate: 'notify' });
    await general.waitForMessageText('the screen to follow the tap', screen, (text) => text.includes('Automatic updates: NOTIFY ONLY'));
    assert.deepEqual(general.getKeyboardLabels(screen)[0], ['Automatic', '✓ Notify only', 'Off']);

    await general.tapAndAwaitAnswer(screen, 'upd_notes_off');
    assert.deepEqual(JSON.parse(fs.readFileSync(getInstanceSettingsFilePath(), 'utf8')), { autoUpdate: 'notify', whatsNew: false });
    await general.waitForMessageText("the what's-new line to follow the tap", screen, (text) => text.includes("What's new after an update: not shown"));

    await general.sendAndAwaitReply('/update whatsnew on', '✅ What\'s new after an update: shown.');
    await general.sendAndAwaitReply('/update off', '✅ Automatic updates: off.');
    assert.deepEqual(JSON.parse(fs.readFileSync(getInstanceSettingsFilePath(), 'utf8')), { autoUpdate: 'off', whatsNew: true });

    // A hand edit the way an editor saves it: a new file renamed over the old.
    const editedPath = `${getInstanceSettingsFilePath()}.by-hand`;
    fs.writeFileSync(editedPath, '{"autoUpdate":"notify","whatsNew":false}\n');
    fs.renameSync(editedPath, getInstanceSettingsFilePath());
    await general.sendAndAwaitReply('/update', 'Automatic updates: NOTIFY ONLY');

    // Back to the baseline: this long flow must never reach the updater's first check with updates on.
    await general.sendAndAwaitReply('/update off', '✅ Automatic updates: off.');
  });

  // ── /stt ─────────────────────────────────────────────────────────────

  it('/stt opens the screen, also as /voice: it names the settings file beside the env file and offers only Add engine, Language and Close — nothing of the local engine', async () => {
    const screen = await topic.sendAndAwaitReply('/stt', '🎙 Voice recognition');
    assert.ok(screen.text.includes(`no file yet (${getSttConfigFilePath()})`), screen.text);
    assert.match(screen.text, /No engines yet/);
    assert.deepEqual(topic.getKeyboardLabels(screen), [['➕ Add engine'], ['🌐 Language: auto'], ['✖️ Close']]);
    assert.ok(findButtonData(screen, 'stt_ad_').length <= 64, 'the callback data fits Telegram\'s 64 bytes');
    await topic.sendAndAwaitReply('/voice', '🎙 Voice recognition');
    const menuCommands = listMenuCommandNames();
    assert.ok(menuCommands.includes('stt'), 'the menu lists /stt');
    assert.ok(!menuCommands.includes('voice') && !menuCommands.includes('speech'), 'the aliases stay hidden');
  });

  it('Add engine → GigaAM while the model is not installed: the confirmation says what it costs, nothing is written, Cancel leaves everything as it was', async () => {
    const dataDir = getLayout().dataDir;
    assert.equal(fs.existsSync(getSttPaths(dataDir).markerFile), false, 'the model is not installed');
    const readFileOrNull = (): string | null => (fs.existsSync(getSttConfigFilePath()) ? fs.readFileSync(getSttConfigFilePath(), 'utf8') : null);
    const fileBefore = readFileOrNull();

    const screen = await topic.sendAndAwaitReply('/stt', '🎙 Voice recognition');
    await tapButton(screen, 'stt_ad_');
    await topic.waitForMessageText('the add menu', screen, (text) => text.includes('Which engine do you want to add?'));
    assert.ok(topic.getKeyboardLabels(screen).flat().includes('GigaAM (local)'), 'offered although it is not installed');
    await tapButton(screen, 'stt_an_gg_');
    await topic.waitForMessageText('the install confirmation', screen, (text) => text.startsWith('Enable local recognition?'));
    assert.match(screen.text, /About 400 MB are downloaded/);
    assert.match(screen.text, /up to about 0\.9 GB for long ones/);
    assert.match(screen.text, /Russian only/);
    assert.deepEqual(topic.getKeyboardLabels(screen).flat(), ['⬇️ Install', 'Cancel']);
    assert.equal(readFileOrNull(), fileBefore, 'asking writes nothing');

    await tapButton(screen, 'stt_bk_'); // Cancel
    await topic.waitForMessageText('the main screen again', screen, (text) => text.includes('Engines, tried in this order') || text.includes('No engines yet'));
    assert.deepEqual(topic.getKeyboardLabels(screen).flat(), ['➕ Add engine', '🌐 Language: auto', '✖️ Close']);
    assert.equal(readFileOrNull(), fileBefore, 'cancelling writes nothing');
    assertNoInstallStarted();
    assert.equal(fs.existsSync(getSttPaths(dataDir).markerFile), false);
  });

  it('the local engine lives on its own card: Add engine → GigaAM opens it, idle and workers are there and nowhere else, "Remove from list" keeps the files, "Remove model files" asks, deletes them and the row', async () => {
    writeInstalledMarker(getLayout().dataDir); // the model files are in place: adding needs no install
    const screen = await topic.sendAndAwaitReply('/stt', '🎙 Voice recognition');
    await tapButton(screen, 'stt_ad_');
    await topic.waitForMessageText('the add menu', screen, (text) => text.includes('Which engine do you want to add?'));
    assert.ok(topic.getKeyboardLabels(screen).flat().includes('GigaAM (local)'), 'offered while it is not in the list');
    await tapButton(screen, 'stt_an_gg_');
    await topic.waitForMessageText('GigaAM\'s card', screen, (text) => text.includes('GigaAM v3 — local, Russian only'));
    assert.match(screen.text, /Status: ready · stopped/);
    assert.match(screen.text, /up to ~0\.9 GB on a long voice note/);
    const cardLabels = topic.getKeyboardLabels(screen).flat();
    for (const label of ['⏱ Timeout: 10s+25%', '⏱ Exit after idle: 60 min', '⚙️ Workers: 4', 'Remove from list', '🗑 Remove model files', '⬅️ Back']) {
      assert.ok(cardLabels.includes(label), `${label} in ${cardLabels.join(' | ')}`);
    }
    assert.deepEqual(readSttFile().engines.map((engine) => engine.kind), ['gigaam']);

    // Idle exit is set here and nowhere else; the picker returns to the card.
    await tapButton(screen, 'stt_im_g_');
    await topic.waitForMessageText('the idle picker', screen, (text) => text.includes('How long may the local engine sit idle'));
    await tapButton(screen, 'stt_is_g_5_');
    await topic.waitForMessageText('the card again', screen, (text) => text.includes('GigaAM v3 — local, Russian only'));
    assert.equal(readSttFile().gigaam?.idleMinutes, 5);
    assert.ok(topic.getKeyboardLabels(screen).flat().includes('⏱ Exit after idle: 5 min'));
    await tapButton(screen, 'stt_im_g_');
    await topic.waitForMessageText('the idle picker', screen, (text) => text.includes('How long may the local engine sit idle'));
    await tapButton(screen, 'stt_is_g_15_');
    await topic.waitForMessageText('the card again', screen, (text) => text.includes('Status: ready'));

    // Workers likewise: the picker, a save, back on the card — and back to 4.
    await tapButton(screen, 'stt_wm_g_');
    await topic.waitForMessageText('the workers picker', screen, (text) => text.includes('How many pieces of a long voice note'));
    await tapButton(screen, 'stt_ws_g_8_');
    await topic.waitForMessageText('the card again', screen, (text) => text.includes('Status: ready'));
    assert.equal(readSttFile().gigaam?.workers, 8);
    assert.ok(topic.getKeyboardLabels(screen).flat().includes('⚙️ Workers: 8'));
    await tapButton(screen, 'stt_wm_g_');
    await topic.waitForMessageText('the workers picker', screen, (text) => text.includes('How many pieces of a long voice note'));
    await tapButton(screen, 'stt_ws_g_4_');
    await topic.waitForMessageText('the card again', screen, (text) => text.includes('Status: ready'));
    assert.equal(readSttFile().gigaam?.workers, undefined, 'the default is not stored: it is not a choice');
    assert.equal(readSttFile().gigaam?.idleMinutes, 15, 'while a 15 picked on purpose is, since 15 is no longer the default');

    // The main screen: the state rides on the row, no local control anywhere.
    await tapButton(screen, 'stt_bk_');
    await topic.waitForMessageText('the main screen', screen, (text) => text.includes('Engines, tried in this order'));
    assert.deepEqual(topic.getKeyboardLabels(screen).flat(), ['1. GigaAM (local) · stopped · 10s+25% · ✓', '➕ Add engine', '🌐 Language: auto', '✖️ Close']);

    // Remove from list: the files stay, the main screen forgets the engine, Add engine brings it back with no install.
    await tapButton(screen, 'stt_oe_g_');
    await topic.waitForMessageText('the card', screen, (text) => text.includes('GigaAM v3'));
    await tapButton(screen, 'stt_ra_g_');
    await topic.waitForMessageText('the confirmation', screen, (text) => text.includes('Its files stay on disk'));
    await tapButton(screen, 'stt_rd_g_');
    await topic.waitForMessageText('the list without it', screen, (text) => text.includes('No engines yet'));
    assert.deepEqual(readSttFile().engines, []);
    assert.ok(fs.existsSync(getSttPaths(getLayout().dataDir).markerFile), 'the model files are still there');
    assert.deepEqual(topic.getKeyboardLabels(screen).flat(), ['➕ Add engine', '🌐 Language: auto', '✖️ Close']);
    await tapButton(screen, 'stt_ad_');
    await topic.waitForMessageText('the add menu', screen, (text) => text.includes('Which engine do you want to add?'));
    await tapButton(screen, 'stt_an_gg_');
    await topic.waitForMessageText('GigaAM\'s card', screen, (text) => text.includes('GigaAM v3 — local, Russian only'));

    // Remove model files: asks first (Cancel returns to the card), then the files and the row go.
    await tapButton(screen, 'stt_fa_g_');
    await topic.waitForMessageText('the confirmation', screen, (text) => text.includes('Remove the model files'));
    assert.ok(fs.existsSync(getSttPaths(getLayout().dataDir).markerFile), 'asking removes nothing');
    await tapButton(screen, 'stt_oe_g_');
    await topic.waitForMessageText('the card after Cancel', screen, (text) => text.includes('GigaAM v3 — local, Russian only'));
    await tapButton(screen, 'stt_fa_g_');
    await topic.waitForMessageText('the confirmation', screen, (text) => text.includes('Remove the model files'));
    const answer = await tapButton(screen, 'stt_fd_g_');
    assert.equal(answer, 'Local engine files removed.');
    await topic.waitForMessageText('the main screen without the engine', screen, (text) => text.includes('No engines yet'));
    assert.equal(fs.existsSync(getSttPaths(getLayout().dataDir).markerFile), false, 'the model files are gone');
    assert.deepEqual(readSttFile().engines, []);
    assert.deepEqual(topic.getKeyboardLabels(screen).flat(), ['➕ Add engine', '🌐 Language: auto', '✖️ Close']);
  });

  it('the card of a listed GigaAM whose files are missing: Install asks, Cancel returns to the card, nothing is written and no install starts', async () => {
    const dataDir = getLayout().dataDir;
    assert.equal(fs.existsSync(getSttPaths(dataDir).markerFile), false, 'the model is not installed');
    const fileBefore = readSttFile();
    assertNoInstallStarted();

    // A list that names GigaAM without its files makes the bot fetch the model by itself, the moment it reads the file.
    // A job that is already running (the lock, as the boot flows hold it) keeps the bot from launching the real one.
    holdInstallLock(dataDir);
    try {
      appendInstallProgress(dataDir, { phase: 'downloadingModel', detail: '12/216 MB', bytesDownloaded: 12 * 1024 * 1024 });
      writeSttFileByHand({ ...fileBefore, engines: [{ id: 'g', kind: 'gigaam' }] });
      const screen = await topic.sendAndAwaitReply('/stt', '🎙 Voice recognition');
      await tapButton(screen, 'stt_oe_g_');
      await topic.waitForMessageText('the card of the engine being installed', screen, (text) => text.includes('GigaAM v3 — local, Russian only'));
      assert.match(screen.text, /Status: installing/);
      const installingLabels = topic.getKeyboardLabels(screen).flat();
      assert.ok(installingLabels.includes('📊 Show install progress'), installingLabels.join(' | '));
      assert.ok(!installingLabels.includes('⬇️ Install'), 'nothing to start while a job runs');
      assert.ok(!installingLabels.includes('🗑 Remove model files'), 'and nothing to remove');

      // The job ends without leaving the model behind: the files are still missing and the bot starts nothing of its own.
      fs.rmSync(getSttPaths(dataDir).progressFile, { force: true });
      releaseInstallLock(dataDir);
      await tapButton(screen, 'stt_bk_');
      await topic.waitForMessageText('the main screen', screen, (text) => text.includes('Engines, tried in this order'));
      await tapButton(screen, 'stt_oe_g_');
      await topic.waitForMessageText('the card of the engine that is not installed', screen, (text) => text.includes('Status: not installed'));
      const cardLabels = topic.getKeyboardLabels(screen).flat();
      assert.ok(cardLabels.includes('⬇️ Install'), cardLabels.join(' | '));
      assert.ok(!cardLabels.includes('🗑 Remove model files'), 'no files to remove');
      assert.deepEqual(readSttFile().engines, [{ id: 'g', kind: 'gigaam' }]);
      const fileWithEngine = fs.readFileSync(getSttConfigFilePath(), 'utf8');

      await tapButton(screen, 'stt_ec_g_'); // Install
      await topic.waitForMessageText('the install confirmation', screen, (text) => text.startsWith('Enable local recognition?'));
      assert.deepEqual(topic.getKeyboardLabels(screen).flat(), ['⬇️ Install', 'Cancel']);
      assert.equal(fs.readFileSync(getSttConfigFilePath(), 'utf8'), fileWithEngine, 'asking writes nothing');

      await tapButton(screen, 'stt_oe_g_'); // Cancel: back to the card the confirmation was opened from
      await topic.waitForMessageText('the card again', screen, (text) => text.includes('GigaAM v3 — local, Russian only'));
      assert.match(screen.text, /Status: not installed/);
      assert.ok(topic.getKeyboardLabels(screen).flat().includes('⬇️ Install'));
      assert.equal(fs.readFileSync(getSttConfigFilePath(), 'utf8'), fileWithEngine, 'cancelling writes nothing');
      assertNoInstallStarted();
    } finally {
      releaseInstallLock(dataDir);
      fs.rmSync(getSttPaths(dataDir).progressFile, { force: true });
      writeSttFileByHand(fileBefore);
    }
  });

  it('a custom server through the typed steps: the address with a login and the pasted key are deleted and never reach a bot message or the output trace', async () => {
    await topic.sendAndAwaitReply('/trace on', 'Tracing enabled for this thread');
    const screen = await topic.sendAndAwaitReply('/stt', '🎙 Voice recognition');
    await tapButton(screen, 'stt_ad_');
    await topic.waitForMessageText('the add menu', screen, (text) => text.includes('Which engine do you want to add?'));
    await tapButton(screen, 'stt_an_ur_');
    await topic.waitForMessageText('the address prompt', screen, (text) => text.includes('Send the address of the server'));

    const loginMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `http://${addressLogin}@stt.example.test:8000`);
    await topic.waitForMessage('the login refusal', (message) => message.message_id > loginMessageId && message.text.includes('Do not put a login or key into the address'));
    assert.equal(fakeTelegram.getMessage(loginMessageId)?.isDeleted, true, 'an address with a login is deleted from the topic');

    const workingBaseUrl = workingSpeechUrl.replace('/v1/audio/transcriptions', '');
    fakeTelegram.pushOperatorMessage(topicThreadId, workingBaseUrl);
    await topic.waitForMessageText('the key question', screen, (text) => text.includes('Does this server need an API key?'));
    await tapButton(screen, 'stt_ku_y_');
    await topic.waitForMessageText('the key prompt', screen, (text) => text.includes('Paste the API key now'));
    const keyMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, pastedSpeechKey);
    await topic.waitForMessageText('the key saved', screen, (text) => text.includes('Key saved'));
    assert.equal(fakeTelegram.getMessage(keyMessageId)?.isDeleted, true, 'the pasted key is deleted from the topic');

    const file = readSttFile();
    assert.deepEqual(file.engines.map((engine) => [engine.kind, engine.url, engine.apiKey]), [['url', workingSpeechUrl, pastedSpeechKey]], 'a base address is completed to the transcription endpoint');
    assert.equal(fs.statSync(getSttConfigFilePath()).mode & 0o777, 0o600, 'the file with the key is private');

    const everythingTheBotSaid = JSON.stringify(topic.listMessages().map((message) => message.text));
    assert.ok(!everythingTheBotSaid.includes(pastedSpeechKey) && !everythingTheBotSaid.includes(addressLogin), 'no bot message repeats the key or the login');
    await getCharness().waitFor('the redacted previews in the output trace', replyTimeoutMs, () => {
      const trace = readOutputTrace();
      return trace.includes(redactedKeyTraceMarker) && trace.includes(redactedAddressTraceMarker);
    });
    const trace = readOutputTrace();
    for (const secret of [pastedSpeechKey, addressLogin, 'pw-4711@']) assert.ok(!trace.includes(secret), `the output trace does not contain ${secret}`);
  });

  it('a tap saves to stt.json, and a keyboard from before a hand edit is refused without writing anything', async () => {
    const screen = await topic.sendAndAwaitReply('/stt', '🎙 Voice recognition');
    await tapButton(screen, 'stt_oe_');
    await topic.waitForMessageText('the engine card', screen, (text) => text.includes('Ready.'));
    const cloudLabels = topic.getKeyboardLabels(screen).flat();
    assert.ok(cloudLabels.includes('⏱ Timeout: 10s+25%'), cloudLabels.join(' | '));
    assert.ok(!cloudLabels.some((label) => /Exit after idle|Workers|model files|Remove from list/.test(label)), `a cloud engine\'s card has the common controls and its key only: ${cloudLabels.join(' | ')}`);
    await tapButton(screen, 'stt_us_');
    await topic.waitForMessageText('the card re-rendered as switched off', screen, (text) => text.includes('Not in use'));
    assert.equal(readSttFile().engines[0].isDisabled, true, 'the tap is saved');
    await tapButton(screen, 'stt_us_');
    await topic.waitForMessageText('the card re-rendered as in use', screen, (text) => text.includes('Ready.'));
    assert.equal(readSttFile().engines[0].isDisabled, undefined, 'and switched back');

    const staleButton = findButtonData(screen, 'stt_us_');
    writeSttFileByHand({ ...readSttFile(), language: 'ru' });
    const answer = await topic.tapAndAwaitAnswer(screen, staleButton);
    assert.equal(answer, 'The settings changed — refreshed.');
    await topic.waitForMessageText('the main screen after the refusal', screen, (text) => text.includes('Language: ru'));
    assert.equal(readSttFile().engines[0].isDisabled, undefined, 'the stale tap wrote nothing');
  });

  it('a slash command ends an armed key step: the retired prompt says so and the next key-like message is no longer taken for it', async () => {
    const screen = await topic.sendAndAwaitReply('/stt', '🎙 Voice recognition');
    await tapButton(screen, 'stt_ad_');
    await topic.waitForMessageText('the add menu', screen, (text) => text.includes('Which engine do you want to add?'));
    await tapButton(screen, 'stt_an_gq_');
    await topic.waitForMessageText('the key prompt', screen, (text) => text.includes('Paste the API key now'));

    await topic.sendAndAwaitReply('/thinking', 'Current thinking mode');
    await topic.waitForMessageText('the prompt retired', screen, (text) => text === 'Cancelled.');
    const enginesBefore = readSttFile().engines.length;
    const strayMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, strayGroqKey);
    await topic.waitForMessage('the plain message handled as ordinary text', (message) => message.message_id > strayMessageId && message.text.includes('Run /claude or /opencode'));
    assert.notEqual(fakeTelegram.getMessage(strayMessageId)?.isDeleted, true, 'no key step is armed: the message is not taken for a key');
    assert.equal(readSttFile().engines.length, enginesBefore, 'nothing was saved');
  });

  // ── /login ───────────────────────────────────────────────────────────

  it('/claude <text> starts the fake agent in the topic, and the text is its first prompt', async () => {
    await topic.sendAndAwaitReply(`/claude ${startTextLabel} [fake:answer] fix the test`, 'ready in');
    await getCharness().waitFor('the start command\'s text to reach the agent', agentStartTimeoutMs, () => getAgentTurns(startTextLabel).length > 0);
    const prompts = getAgentPrompts(startTextLabel);
    assert.equal(prompts.length, 1, 'the text reached the agent once');
    assert.ok(prompts[0].text.includes(`${startTextLabel} [fake:answer] fix the test`), prompts[0].text);
  });

  it('the agent runs: a bare /claude says so, `/claude <text>` sends the text to it instead', async () => {
    const runningNotice = await topic.sendAndAwaitReply('/claude', alreadyRunningText);
    const commandId = fakeTelegram.pushOperatorMessage(topicThreadId, `/claude ${awakeTextLabel} [fake:answer] now the docs`, { replyToMessageId: runningNotice.message_id });
    await getCharness().waitFor('the text to reach the running agent', agentStartTimeoutMs, () => getAgentTurns(awakeTextLabel).length > 0);
    // The topic's queue is past the command once this is answered: a second copy, or a line of its own, would be out by then.
    await topic.sendAndAwaitReply(barrierCommand, 'Not/AZone');
    assert.equal(getAgentPrompts(awakeTextLabel).length, 1, 'the text reached the agent once');
    assert.ok(getAgentPrompts(awakeTextLabel)[0].text.includes(alreadyRunningText), 'sent as a reply, it carries the quoted message, as typed text does');
    assert.equal(getAgentTurns(awakeTextLabel)[0].pid, getAgentTurns(startTextLabel)[0].pid, 'the same process: nothing was restarted');
    assert.ok(!topic.listMessages().some((message) => message.message_id > commandId && message.text.includes(alreadyRunningText)), 'the text was sent, so nothing says «already running»');
  });

  it('/login relays the sign-in link; the pasted code reaches the CLI, its message is deleted and the sign-in is confirmed', async () => {
    const urlMessage = await topic.sendAndAwaitReply('/login', fakeLoginUrl);
    assert.match(urlMessage.text, /To sign in to Claude/);

    const codeMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, pastedLoginCode);
    await topic.waitForMessage('the code relayed', (message) => message.text.includes('Login code relayed to Claude'));
    await topic.waitForMessage('the sign-in confirmed', (message) => message.text.includes('✅ Signed in to Claude.'));
    assert.equal(fakeTelegram.getMessage(codeMessageId)?.isDeleted, true, 'the code message was deleted — it is a single-use secret');
    assert.equal(fs.readFileSync(path.join(authStateDir, 'code.txt'), 'utf8'), pastedLoginCode, 'the code reached the CLI');
  });

  it('a pending /login does not swallow the topic: the link offers /esc, a stray message gets the waiting hint, /esc cancels and the next message reaches the agent', async () => {
    fs.rmSync(path.join(authStateDir, 'logged-in'), { force: true });
    const urlMessage = await topic.sendAndAwaitReply('/login', fakeLoginUrl);
    assert.ok(urlMessage.text.endsWith(escToCancelHint), 'the link message ends with the /esc shortcut');
    const loginPid = readLoginPid();
    assert.ok(checkIsProcessAlive(loginPid), 'the sign-in CLI is waiting for the code');

    const strayMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, 'are you still there? this is not a code');
    const hint = await topic.waitForMessage('the waiting hint', (message) => message.message_id > strayMessageId && message.text.includes('Waiting for the login code'));
    assert.ok(hint.text.endsWith(escToCancelHint), 'the hint offers /esc');
    assert.notEqual(fakeTelegram.getMessage(strayMessageId)?.isDeleted, true, 'a stray message is not a secret and stays');
    assert.ok(checkIsProcessAlive(loginPid), 'the stray message did not reach the sign-in CLI');

    await topic.sendAndAwaitReply('/esc', 'Login cancelled');
    await getCharness().waitFor('the sign-in CLI to end', stopTimeoutMs, () => !checkIsProcessAlive(loginPid));

    fakeTelegram.pushOperatorMessage(topicThreadId, `${afterCancelPromptLabel} [fake:answer] hello again`);
    await getCharness().waitFor('the prompt to reach the agent', agentStartTimeoutMs, () => getAgentTurns(afterCancelPromptLabel).length > 0);
  });

  // ── a voice note ─────────────────────────────────────────────────────

  it('a voice note goes through stt.json: the broken engine in front falls through to the working one, the transcript is echoed and reaches the agent', async () => {
    // A hand edit, applied by the next voice note with no restart: the broken engine goes first.
    const file = readSttFile();
    writeSttFileByHand({ ...file, engines: [{ id: 'u9', kind: 'url', url: brokenSpeechUrl }, ...file.engines] });
    fakeTelegram.registerFile(voiceFileId, Buffer.alloc(voiceFileBytes, 7));

    const voiceMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds);
    await topic.waitForMessage('the transcript echo', (message) => message.message_id > voiceMessageId && message.text === `🎤 ${voiceTranscript}`);
    await getCharness().waitFor('the transcript to reach the agent', agentStartTimeoutMs, () => getAgentTurns(voiceTurnLabel).length > 0);
    assert.ok(getAgentPrompts(voiceTurnLabel).some((prompt) => prompt.text.includes('remember the milk')), 'the agent got the recognised words');

    assert.deepEqual(fakeTelegram.downloadedFilePaths, [`voice/${voiceFileId}.oga`], 'the voice file was fetched from the file endpoint');
    assert.equal(brokenSpeechEngine.requests.length, 1, 'a failing engine that is not the last is tried once');
    assert.equal(workingSpeechEngine.requests.length, 1);
    const [request] = workingSpeechEngine.requests;
    assert.equal(request.path, '/v1/audio/transcriptions');
    assert.equal(request.authorization, `Bearer ${pastedSpeechKey}`, 'the key typed in /stt is the bearer token');
    assert.equal(request.language, 'ru', 'the language set by the hand edit reaches the engine');
    assert.equal(request.model, 'whisper-1');
    assert.equal(request.audioBytes, voiceFileBytes, 'the downloaded audio is what was uploaded');

    const brokenName = `url:${new URL(brokenSpeechUrl).host}`;
    const workingName = `url:${new URL(workingSpeechUrl).host}`;
    const botOutput = getCharness().output;
    assert.ok(botOutput.includes(`[transcribe] ${brokenName} failed (`), 'the fallback is logged with the failing engine');
    assert.ok(botOutput.includes(`falling back to ${workingName}`));
    assert.ok(botOutput.includes(`[transcribe] ok via ${workingName} in `));
    assert.ok(botOutput.includes(`(${voiceDurationSeconds}s audio)`), 'Telegram\'s voice duration reaches the recognition');
    assert.ok(!botOutput.includes(pastedSpeechKey), 'the key is nowhere in the bot output');

    // /doctor names the engines in the order the voice note tried them, and the one that recognised it.
    const doctor = await topic.sendAndAwaitReply('/doctor', 'Charness Doctor');
    const brokenHost = new URL(brokenSpeechUrl).host;
    const workingHost = new URL(workingSpeechUrl).host;
    assert.ok(doctor.text.includes(`🎙 Voice recognition: ${brokenHost} → `), `the broken engine first:\n${doctor.text}`);
    const lastVoiceLine = findLineStartingWith(doctor.text, '🎙 Last voice note, ');
    assert.ok(lastVoiceLine.endsWith(`: recognised by ${workingHost}`), `the engine that recognised it:\n${doctor.text}`);
    assert.ok(!doctor.text.includes(pastedSpeechKey), 'no key in /doctor');
  });

  it('the last engine retries a temporary failure after telling the topic, and the retry succeeds', async () => {
    const file = readSttFile();
    writeSttFileByHand({ ...file, engines: [{ id: 'f1', kind: 'url', url: flakySpeechUrl }] });
    const voiceMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds);
    await topic.waitForMessage('the retry notice', (message) => message.message_id > voiceMessageId && message.text.includes('Retrying in 5 s'));
    await topic.waitForMessage('the transcript after the retry', (message) => message.message_id > voiceMessageId && message.text === `🎤 ${retriedTranscript}`);
    assert.equal(flakySpeechEngine.requests.length, 2, 'one failed try, one retry');
  });

  it('a voice note with no usable engine is told why: listed engines that cannot be used, or none set up', async () => {
    const file = readSttFile();
    writeSttFileByHand({ ...file, engines: [{ id: 'k1', kind: 'groq' }] });
    const unusableMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds);
    await topic.waitForMessage('the unusable-engines notice', (message) => message.message_id > unusableMessageId && message.text.includes('none of the listed speech engines can be used right now'));
    // /doctor says why the listed engine is skipped, and that the last voice note failed.
    const failedVoiceLine = /^⚠️ Last voice note, (just now|\d+ min ago): failed — no speech engine available$/m;
    const unusableDoctor = await topic.sendAndAwaitReply('/doctor', 'Charness Doctor');
    assert.ok(unusableDoctor.text.includes('🎙 Voice recognition: Groq (no API key)'), `the skipped engine with why:\n${unusableDoctor.text}`);
    assert.match(unusableDoctor.text, failedVoiceLine);

    writeSttFileByHand({ ...file, engines: [] });
    const emptyMessageId = fakeTelegram.pushOperatorVoice(topicThreadId, voiceFileId, voiceDurationSeconds);
    await topic.waitForMessage('the nothing-set-up notice', (message) => message.message_id > emptyMessageId && message.text.includes('Voice needs a speech-recognition engine'));
    assert.equal(workingSpeechEngine.requests.length, 1, 'no engine was asked for these two');
    const emptyDoctor = await topic.sendAndAwaitReply('/doctor', 'Charness Doctor');
    assert.ok(emptyDoctor.text.includes('🎙 Voice recognition: no engines set up'), emptyDoctor.text);
    assert.match(emptyDoctor.text, failedVoiceLine);
  });

  /** Put the fake agent's question (`ask` mode) to the topic: resolves the question message once it is up with its buttons. */
  async function askQuestion(promptLabel: string): Promise<FakeTelegramMessage> {
    const sentMessageId = fakeTelegram.pushOperatorMessage(topicThreadId, `${promptLabel} [fake:ask] ask me something`);
    const question = await topic.waitForMessage(`the question of ${promptLabel}`, (message) => message.message_id > sentMessageId && message.text.includes(fakeAskQuestion.question) && message.reply_markup !== undefined);
    const optionData = topic.getKeyboardData(question);
    assert.ok(optionData.length === 2 && optionData.every((row) => row.length === 1 && row[0].startsWith('qs_')), 'one button per option');
    // The agent goes on at once: from here its turn is over, and what reaches it next is the answer.
    await topic.waitForMessage('the agent going on after its question', (message) => message.message_id > question.message_id && message.text.includes(fakeAskWentOnTurnText));
    return question;
  }

  /** The answers the agent read, in order: each a message with the question and its answer. */
  const readDeliveredAnswers = (): string[] =>
    readJsonLines<FakeClaudePrompt>(path.join(getLayout().fakeLogDir, fakeClaudeLogFileNames.prompts)).map((prompt) => prompt.text).filter((text) => text.includes('[Answer to your question asked '));

  /** The agent reads `answer`, whole, after the `answersBefore` answers it had read already. */
  async function waitForDeliveredAnswer(answer: string, answersBefore: number): Promise<void> {
    await getCharness().waitFor('the answer to reach the agent', agentStartTimeoutMs, () => readDeliveredAnswers().length > answersBefore);
    assert.ok(readDeliveredAnswers()[answersBefore].includes(`\nAnswer: ${answer}\n`), readDeliveredAnswers()[answersBefore]);
  }

  it('an open question\'s buttons: the tap on a short option is answered with it whole; on one longer than a toast holds, with its start — the question message keeps the question and carries the whole answer, nothing is posted beside it, and the agent gets the whole label', async () => {
    const answersBefore = readDeliveredAnswers().length;
    const shortQuestion = await askQuestion('ASK-1');
    assert.equal(await topic.tapAndAwaitAnswer(shortQuestion, topic.getKeyboardData(shortQuestion)[0][0]), fakeAskQuestion.shortOptionLabel, 'a label that fits is the toast, whole');
    await waitForDeliveredAnswer(fakeAskQuestion.shortOptionLabel, answersBefore);

    assert.ok(fakeAskQuestion.longOptionLabel.length > 200, 'precondition: the long label is longer than a toast holds');
    const longQuestion = await askQuestion('ASK-2');
    const toast = await topic.tapAndAwaitAnswer(longQuestion, topic.getKeyboardData(longQuestion)[1][0]);
    assert.ok(toast.length <= 200 && toast.endsWith('…'), `the toast fits: ${toast.length} characters`);
    assert.ok(fakeAskQuestion.longOptionLabel.startsWith(toast.slice(0, -1)), 'it is the start of the label');
    await topic.waitForMessageText('the question message edited to carry the whole answer', longQuestion, (text) => text.endsWith(`\n\n${enDict['agent.question_answered_note'].replace('{answer}', fakeAskQuestion.longOptionLabel)}`));
    assert.ok(longQuestion.text.includes(fakeAskQuestion.question) && longQuestion.text.includes(fakeAskQuestion.shortOptionLabel), 'the question and its options stay above the answer');
    assert.equal(longQuestion.reply_markup, undefined, 'the answer stands in place of the buttons');
    // The agent gets the whole label, not the toast.
    await waitForDeliveredAnswer(fakeAskQuestion.longOptionLabel, answersBefore + 1);
    // The answer is in the topic once: the edited question message. The tap posted nothing beside it (a question message
    // lists every option, so the label alone is no sign of an answer).
    const longAnswerNote = enDict['agent.question_answered_note'].replace('{answer}', fakeAskQuestion.longOptionLabel);
    assert.equal(topic.listMessages().filter((message) => message.text.includes(longAnswerNote)).length, 1, 'the whole answer appears once');
    assert.deepEqual(topic.listMessages().filter((message) => message.text.includes(fakeAskQuestion.longOptionLabel) && !message.text.includes(fakeAskQuestion.question)), [], 'nothing is posted beside the question message');
  });

  it('a question whose message can no longer be edited to show the answer (it was deleted): a label longer than a toast is posted in full instead', async () => {
    const answersBefore = readDeliveredAnswers().length;
    const question = await askQuestion('ASK-3');
    const [, [longOptionData]] = topic.getKeyboardData(question);
    question.isDeleted = true; // gone from the topic; its buttons still reach the bot
    const toast = await topic.tapAndAwaitAnswer(question, longOptionData);
    assert.ok(toast.length <= 200 && toast.endsWith('…'), `the toast fits: ${toast.length} characters`);
    const posted = await topic.waitForMessage('the label posted in full', (message) => message.text === fakeAskQuestion.longOptionLabel);
    assert.ok(posted.message_id > question.message_id);
    await waitForDeliveredAnswer(fakeAskQuestion.longOptionLabel, answersBefore);
    assert.equal(topic.listMessages().filter((message) => message.text === fakeAskQuestion.longOptionLabel).length, 1, 'posted once');
  });

  it('a /claude sent on the reply to /quit starts a fresh session, though the process takes its time to leave', async () => {
    const exitDelayPath = path.join(getLayout().fakeStateDir, fakeClaudeExitFlushDelayFileName);
    // A process that took a turn writes its transcript metadata back a moment after the stop signal: the stop is not instant.
    fs.writeFileSync(exitDelayPath, slowProcessExitMs.toString());
    try {
      fakeTelegram.pushOperatorMessage(topicThreadId, `${slowQuitPromptLabel} [fake:answer] a turn, so the process has something to write back`);
      await getCharness().waitFor('the turn of the agent that will be quit', agentStartTimeoutMs, () => getAgentTurns(slowQuitPromptLabel).length === 1);
      const [quitTurn] = getAgentTurns(slowQuitPromptLabel);
      const launchesBefore = getSessionLaunches().length;

      const stoppedNotice = await topic.sendAndAwaitReply('/quit', 'stopped');
      assert.equal(checkIsProcessAlive(quitTurn.pid), false, '«stopped» is said once the process is gone');
      await topic.sendAndAwaitReply('/claude', 'ready in');
      // Only what came after «stopped»: an earlier step makes the running agent say it on purpose.
      assert.ok(!topic.listMessages().some((message) => message.message_id > stoppedNotice.message_id && message.text.includes(alreadyRunningText)), 'nothing is «already running» after «stopped»');
      assert.equal(getSessionLaunches().length, launchesBefore + 1, 'the /claude started a fresh session');
    } finally {
      fs.rmSync(exitDelayPath, { force: true });
    }
  });

  it('/quit tears down a pending /login: its pty ends', async () => {
    fs.rmSync(path.join(authStateDir, 'logged-in'), { force: true });
    await topic.sendAndAwaitReply('/login', fakeLoginUrl);
    const loginPid = readLoginPid();
    assert.ok(checkIsProcessAlive(loginPid), 'the sign-in CLI is waiting for the code');

    fakeTelegram.pushOperatorMessage(topicThreadId, '/quit');
    await getCharness().waitFor('the sign-in CLI to end', stopTimeoutMs, () => !checkIsProcessAlive(loginPid));
  });

  // ── /claude_mode: the per-turn lifecycle (L5) ────────────────────────

  it('a conversation whose CLI is below the gate is refused the per-turn backend — by the tap and by the typed argument (L-D10)', async () => {
    const versionOverridePath = path.join(getLayout().fakeStateDir, fakeClaudeCodeVersionOverrideFileName);
    fs.writeFileSync(versionOverridePath, belowGateClaudeCodeVersion);
    try {
      await topic.sendAndAwaitReply('/claude', 'ready in');
      fakeTelegram.pushOperatorMessage(topicThreadId, `${belowGatePromptLabel} [fake:answer] a turn on the old CLI`);
      await getCharness().waitFor('the prompt to reach the old-version agent', agentStartTimeoutMs, () => getAgentTurns(belowGatePromptLabel).length === 1);
      await getCharness().waitFor('the old CLI version known to the bot', replyTimeoutMs, () => readPersistedState().agents?.[threadKeyString]?.jsonStreamTail?.claudeCodeVersion === belowGateClaudeCodeVersion);
      const oldProcessPid = getSessionLaunches().at(-1)?.pid;
      assert.ok(oldProcessPid, 'the old-version process was launched');

      const picker = await topic.sendAndAwaitReply('/claude_mode', 'Claude Code backend:');
      await topic.tapAndAwaitAnswer(picker, `ccmode_${perTurnAdapterName}`);
      const tapRefusal = await topic.waitForMessage('the tap refused', (message) => message.text.includes('Per-turn needs Claude Code'));
      assert.match(tapRefusal.text, new RegExp(`${minAutoStopClaudeCodeVersion} or newer — this conversation last ran ${belowGateClaudeCodeVersion}`));
      assert.match(tapRefusal.text, /The backend was not changed/);

      const typedRefusal = await topic.sendAndAwaitReply('/claude_mode perturn', 'Per-turn needs Claude Code');
      assert.match(typedRefusal.text, /The backend was not changed/);

      assert.equal(readPersistedState().agents?.[threadKeyString]?.name, 'claude-json-stream', 'the pick stayed on the idle lifecycle');
      assert.ok(checkIsProcessAlive(oldProcessPid), 'the running process was neither stopped nor replaced');
      assert.equal(getSessionLaunches().at(-1)?.pid, oldProcessPid, 'no new process was started by the refused switches');
      assert.ok(getCharness().output.includes(`[lifecycle] ${threadKeyString}: per-turn refused — Claude Code ${belowGateClaudeCodeVersion} is below ${minAutoStopClaudeCodeVersion}`));

      await topic.sendAndAwaitReply('/quit', 'stopped');
      await getCharness().waitFor('the old-version process to end', stopTimeoutMs, () => !checkIsProcessAlive(oldProcessPid));
    } finally {
      fs.rmSync(versionOverridePath, { force: true });
    }
  });

  it('/claude_mode and /status mark the tmux backend deprecated and point to the recommended one', async () => {
    const picker = await topic.sendAndAwaitReply('/claude_mode', 'Claude Code backend:');
    const callbackData = topic.getKeyboardData(picker).flat();
    const buttonLabels = topic.getKeyboardLabels(picker).flat();
    const getOptionLabel = (optionData: string): string => {
      const optionIndex = callbackData.indexOf(optionData);
      assert.notEqual(optionIndex, -1, `the picker offers ${optionData}`);
      return buttonLabels[optionIndex];
    };

    assert.match(getOptionLabel('ccmode_claude'), /tmux \(deprecated\)/, 'the tmux option says it is deprecated and stays selectable');
    for (const recommendedOption of ['ccmode_claude-json-stream', `ccmode_${perTurnAdapterName}`]) {
      assert.doesNotMatch(getOptionLabel(recommendedOption), /deprecated/i, `${recommendedOption} is not marked deprecated`);
    }
    assert.match(picker.text, tmuxDeprecatedHintPattern, 'the one-line hint names the recommended backend');
    assert.match(picker.text, /Recommended: ⚡ JSON-stream\.\nPick a backend/, 'the hint sits above the line that introduces the buttons');

    // The topic is idle here (the step before ends with `/quit`), so a switch only records the pick: no session starts.
    const switchReply = await topic.sendAndAwaitReply('/claude_mode tmux', 'applies on next start');
    assert.match(switchReply.text, tmuxDeprecatedHintPattern, 'the switch notice carries the hint');
    assert.doesNotMatch(switchReply.text, /tmux \(deprecated\)/, 'the notice names the backend plainly: the hint is the one place that says it');

    const statusReply = await topic.sendAndAwaitReply('/status', 'tmux backend');
    assert.match(statusReply.text, /^⚪ Claude Code — tmux backend, deprecated · stopped$/m, '/status flags a topic on the tmux backend');

    const alreadyReply = await topic.sendAndAwaitReply('/claude_mode tmux', 'Already');
    assert.match(alreadyReply.text, tmuxDeprecatedHintPattern, '«already» carries the hint too');

    // Back to the default, so the next step starts from json-stream; the hint belongs to tmux only.
    const backReply = await topic.sendAndAwaitReply('/claude_mode json', 'applies on next start');
    assert.doesNotMatch(backReply.text, /deprecated/i, 'a switch to a maintained backend carries no hint');
    await getCharness().waitFor('the json-stream pick persisted', replyTimeoutMs, () => readPersistedState().agents?.[threadKeyString]?.name === 'claude-json-stream');
  });

  it('/claude_mode shows the third option; a tap persists the per-turn backend for the topic', async () => {
    const picker = await topic.sendAndAwaitReply('/claude_mode', 'Claude Code backend:');
    assert.deepEqual(topic.getKeyboardData(picker), [['ccmode_claude-json-stream'], [`ccmode_${perTurnAdapterName}`], ['ccmode_claude'], ['ccmode_same']], 'three backends, per-turn in the middle, then General\'s');
    assert.equal(topic.getKeyboardLabels(picker).flat().at(-1), 'As in General (⚡ JSON-stream)');
    assert.ok(topic.getKeyboardLabels(picker).flat().some((label) => label.includes('Per-turn')), 'the option is labelled');

    const answer = await topic.tapAndAwaitAnswer(picker, `ccmode_${perTurnAdapterName}`);
    assert.match(answer, /Switching/);
    await topic.waitForMessage('the pick recorded for the next start', (message) => message.text.includes('Per-turn') && message.text.includes('applies on next start'));
    await getCharness().waitFor('the per-turn backend persisted', replyTimeoutMs, () => readPersistedState().agents?.[threadKeyString]?.name === perTurnAdapterName);
  });

  it('a per-turn pick started on an old CLI keeps the pick and runs the session without the per-turn stop; a newer CLI returns to per-turn by itself (L-D10)', async () => {
    const versionOverridePath = path.join(getLayout().fakeStateDir, fakeClaudeCodeVersionOverrideFileName);
    fs.writeFileSync(versionOverridePath, belowGateClaudeCodeVersion);
    const outputBefore = getCharness().output.length;
    try {
      await topic.sendAndAwaitReply('/claude', 'ready in');
      fakeTelegram.pushOperatorMessage(topicThreadId, `${perTurnOldCliPromptLabels[0]} [fake:answer] a per-turn prompt on the old CLI`);
      await getCharness().waitFor('the prompt to reach the old-version agent', agentStartTimeoutMs, () => getAgentTurns(perTurnOldCliPromptLabels[0]).length === 1);
      const [turn] = getAgentTurns(perTurnOldCliPromptLabels[0]);
      const sessionId = getLaunchSessionId(getSessionLaunchOf(turn.pid)?.argv ?? []);
      await getCharness().waitFor('the old CLI version known to the bot', replyTimeoutMs, () => readPersistedState().agents?.[threadKeyString]?.jsonStreamTail?.claudeCodeVersion === belowGateClaudeCodeVersion);
      const sinceStart = (): string => getCharness().output.slice(outputBefore);
      // The turn's usage line is logged in the step that ends the turn, and the per-turn stop is decided right there; a
      // stop let through logs "stopping" as it starts. A barrier reply after the turn's end: any such line is out by then.
      const countTurnEnds = (): number => sinceStart().split('\n').filter((line) => line.startsWith(`${claudeJsonStreamUsageLogPrefix}${threadKeyString}:`)).length;
      const stopStartLine = `[compact-on-idle] ${threadKeyString} stopping the idle process`;
      await getCharness().waitFor('the old-CLI turn ended', replyTimeoutMs, () => countTurnEnds() >= 1);
      await topic.sendAndAwaitReply(barrierCommand, 'Not/AZone');
      assert.ok(!sinceStart().includes(stopStartLine), 'no stop started at the turn\'s end');
      assert.ok(checkIsProcessAlive(turn.pid), 'an old CLI is never auto-stopped: the process survives its turn');
      assert.ok(!sinceStart().includes(`[compact-on-idle] ${threadKeyString} process stopped`), 'no stop');
      assert.ok(sinceStart().includes(`[lifecycle] ${threadKeyString} is not auto-stopped: Claude Code ${minAutoStopClaudeCodeVersion} or newer is needed`), 'the stop gate said why, once');

      // The process dies on its own (the session id is kept): the next message resumes the conversation THROUGH the
      // ensure, where a refused per-turn pick must stay the pick and run this session without the per-turn stop.
      process.kill(turn.pid, 'SIGKILL');
      await topic.waitForMessage('the session-ended notice', (message) => message.text.includes('session ended'));
      const turnEndsBeforeResume = countTurnEnds();
      fakeTelegram.pushOperatorMessage(topicThreadId, `${perTurnOldCliPromptLabels[1]} [fake:answer] resumed on the old CLI`);
      await getCharness().waitFor('the prompt to reach a resumed old-version agent', agentStartTimeoutMs, () => getAgentTurns(perTurnOldCliPromptLabels[1]).length === 1);
      const [resumedTurn] = getAgentTurns(perTurnOldCliPromptLabels[1]);
      assert.deepEqual(getFlagValues(getSessionLaunchOf(resumedTurn.pid)?.argv ?? [], '--resume'), [sessionId], 'the same conversation, resumed');
      assert.ok(sinceStart().includes(`[lifecycle] ${threadKeyString}: per-turn refused — Claude Code ${belowGateClaudeCodeVersion} is below ${minAutoStopClaudeCodeVersion}`));
      assert.ok(sinceStart().includes(`[lifecycle] ${threadKeyString}: the per-turn pick is kept; this session runs without the per-turn stop`));
      assert.equal(readPersistedState().agents?.[threadKeyString]?.name, perTurnAdapterName, 'the per-turn pick is kept — not rewritten to the idle lifecycle');
      await getCharness().waitFor('the resumed turn ended', replyTimeoutMs, () => countTurnEnds() > turnEndsBeforeResume);
      await topic.sendAndAwaitReply(barrierCommand, 'Not/AZone');
      assert.ok(!sinceStart().includes(stopStartLine), 'no stop started at the resumed turn\'s end');
      assert.ok(checkIsProcessAlive(resumedTurn.pid), 'the resumed old-CLI process survives its turn too');

      await topic.sendAndAwaitReply('/quit', 'stopped');
      await getCharness().waitFor('the old-version process to end', stopTimeoutMs, () => !checkIsProcessAlive(resumedTurn.pid));
    } finally {
      fs.rmSync(versionOverridePath, { force: true });
    }
  });

  it('a message runs one turn on the per-turn backend and the process is stopped right after its result', async () => {
    // From here: the previous step killed an old-CLI process on purpose, which IS an unexpected exit.
    const outputBefore = getCharness().output.length;
    await topic.sendAndAwaitReply('/claude', 'ready in');
    fakeTelegram.pushOperatorMessage(topicThreadId, `${perTurnPromptLabels[0]} [fake:answer] first per-turn prompt`);
    await getCharness().waitFor('the first prompt to reach the agent', agentStartTimeoutMs, () => getAgentTurns(perTurnPromptLabels[0]).length === 1);
    const [firstTurn] = getAgentTurns(perTurnPromptLabels[0]);
    await getCharness().waitFor('the process stopped right after its result', perTurnStopTimeoutMs, () => !checkIsProcessAlive(firstTurn.pid));
    // The per-turn stop is the idle stop's teardown; its line follows the bot's own tmux kill, after the process is gone.
    await getCharness().waitFor('the per-turn stop logged by the idle stop\'s teardown', perTurnStopTimeoutMs, () => getCharness().output.slice(outputBefore).includes(`[compact-on-idle] ${threadKeyString} process stopped; the session sleeps`));
    assert.ok(!getCharness().output.slice(outputBefore).includes(`[ClaudeJson] session ${threadKeyString} exited unexpectedly`));
    await getCharness().waitFor('the session id persisted', replyTimeoutMs, () => Boolean(readPersistedState().agents?.[threadKeyString]?.claudeSessionId));
    assert.ok(readPersistedState().agents?.[threadKeyString]?.claudeSessionId, 'the session id is kept: the conversation sleeps');
  });

  it('the next message resumes the sleeping conversation in a new process, which is stopped again after its turn', async () => {
    const [firstTurn] = getAgentTurns(perTurnPromptLabels[0]);
    const sessionId = getLaunchSessionId(getSessionLaunchOf(firstTurn.pid)?.argv ?? []);
    assert.ok(sessionId, 'the first launch named its conversation');

    fakeTelegram.pushOperatorMessage(topicThreadId, `${perTurnPromptLabels[1]} [fake:answer] second per-turn prompt`);
    await getCharness().waitFor('the second prompt to reach a resumed agent', agentStartTimeoutMs, () => getAgentTurns(perTurnPromptLabels[1]).length === 1);
    const [secondTurn] = getAgentTurns(perTurnPromptLabels[1]);
    assert.notEqual(secondTurn.pid, firstTurn.pid, 'a new process per turn');
    assert.deepEqual(getFlagValues(getSessionLaunchOf(secondTurn.pid)?.argv ?? [], '--resume'), [sessionId], 'the same conversation, resumed');
    await getCharness().waitFor('the second process stopped after its turn', perTurnStopTimeoutMs, () => !checkIsProcessAlive(secondTurn.pid));
  });

  it('asleep behind an armed usage-limit wait: `/claude <text>` wakes the agent with the text and ends the wait, so no «continue» comes on top of it later', async () => {
    await armLimitWaitAsleep(limitedPromptLabel);

    fakeTelegram.pushOperatorMessage(topicThreadId, `/claude ${takeOverTextLabel} [fake:answer] do this instead`);
    await getCharness().waitFor('the text to reach the woken agent', agentStartTimeoutMs, () => getAgentTurns(takeOverTextLabel).length === 1);
    assert.equal(getAgentPrompts(takeOverTextLabel).length, 1, 'the text reached the agent once');
    await getCharness().waitFor('the wait to be over: the person took over', replyTimeoutMs, () => readLimitWait() === undefined);
  });

  it('`/schedule <text>` ends an armed usage-limit wait too: its words are the person\'s message like any other', async () => {
    await armLimitWaitAsleep(limitedAgainPromptLabel);

    fakeTelegram.pushOperatorMessage(topicThreadId, `/schedule ${scheduleTextLabel} [fake:answer] every day at 9 check the deploy`);
    await getCharness().waitFor('the schedule request to reach the woken agent', agentStartTimeoutMs, () => getAgentPrompts(scheduleTextLabel).length === 1);
    await getCharness().waitFor('the wait to be over: the person took over', replyTimeoutMs, () => readLimitWait() === undefined);
  });
});
