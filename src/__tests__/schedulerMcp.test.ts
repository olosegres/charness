/**
 * @description Coverage for `scheduler/mcpSurface.ts` (S5):
 *
 *   - token helpers: build/verify round-trip, tampered scope/signature rejected,
 *     malformed tokens rejected, timing-safe compare used (read from source).
 *   - buildSpecFromCreateArgs: exactly-one-of (+ recipe hint), one-shot tolerates
 *     a redundant repeatCount (ignored, not an error), empty-string normalization,
 *     bad cron.
 *   - resolveTargetThreadKey: thread scope (match/mismatch), dir scope
 *     (0 / 1 / >1 bound threads, threadKey requirement + validation).
 *   - END-TO-END over real HTTP: start the server on port 0, connect with the
 *     SDK Client + StreamableHTTPClientTransport using a valid thread-scope
 *     token → create (cron + once + N-times) → list → cancel → list empty;
 *     invalid token rejected; dir-scope with 2 bound threads requires threadKey;
 *     thread-scope create with a mismatching threadKey arg errors; the real
 *     file-send service routes single MP4, mixed photo/video album, and
 *     `as_file` MP4 calls through the exact typed Telegram gateway methods.
 *
 * The end-to-end test uses a REAL StateStore (state.test.ts fake-HOME idiom) and
 * fake armJob/disarmJob + Telegram gateway capturing calls, so the assertions
 * are load-bearing: a broken token verify, scope resolution, tool handler, or
 * MP4/media-group routing fails the round-trip.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { splitMessage } from '../connectors/telegram/messageSplit';
import { buildWorkerRoleReport } from '../utils/workerRoles';
import { beforeEach, afterEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolResultSchema, type CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { StateStore } from '../state';
import { keyToString } from '../sessionKey';
import { DEFAULT_WATCHDOG_MS, watchdogSaveMaxMs } from '../shutdown';
import { getAbortError } from '../utils';
import {
  buildSchedulerMcpToken,
  verifySchedulerMcpToken,
  buildSpecFromCreateArgs,
  resolveTargetThreadKey,
  buildBotMcpToolDigest,
  createSchedulerMcpServer,
  getBotMcpToolDigest,
  getBotMcpToolDefinitions,
  buildMcpServerInstructions,
  serializeSchedulerScope,
  parseSchedulerScope,
  getSchedulerMcpPort,
  resolveSchedulerMcpPort,
  defaultSchedulerMcpPort,
  createSchedulerMcpCancellationLifecycle,
  legacySchedulerMcpClientIdHeader,
  schedulerMcpBindRetryCount,
  schedulerMcpBindRetryDelayMs,
  schedulerMcpClientIdHeader,
  schedulerMcpPendingCancellationMax,
  schedulerMcpPendingCancellationTtlMs,
  type ClaudeProfilesQuery,
  type OptionalBotTools,
  type SchedulerScope,
  type SchedulerMcpHandle,
  type SchedulerMcpDeps,
} from '../scheduler/mcpSurface';
import { claudeProfileNameMaxLength } from '../utils/claudeProfiles';
import { createClaudeProfilesAnswerMemo, type ClaudeProfilesAnswerMemo } from '../utils/claudeProfilesAnswer';
import { resetLegacyNameState } from '../legacyNames';
import { Agent, request, type ClientRequest } from 'node:http';
import { connect, Server, Socket } from 'node:net';
import diagnosticsChannel from 'node:diagnostics_channel';
import type { ScheduleRecord } from '../scheduler/types';
import {
  createSendFilesToThread,
  type SendFilesToThread,
  type SendFilesToThreadOptions,
} from '../utils/fileSendService';
import {
  createSendMessagesToThread,
  type SendMessagesToThread,
  type SendMessagesToThreadOptions,
} from '../utils/messageSendService';
import {
  createFileSendTestRecorderGateway,
  type RecordedFileSendGatewayCall,
} from './fileSendTestRecorder';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { holdPort } from './e2e/isolatedCharness';
import { createPngBytes } from './imageFixtures';
import { postAtOnce } from './postAtOnce';
import { telegramPhotoMaxSidePx } from '../utils/fileSendPlan';
import { formatLocalDateAndClock } from '../utils/localClock';
import {
  workerWatchArmedFileName,
  workerWatchCheckCommand,
  workerWatchCheckCron,
  workerWatchStatusArguments,
  workerWatchStatusEveryMinutes,
  workerWatchUnreportedMinutes,
} from '../scheduler/workerWatch';
import { removeStoreFolder } from './stateStoreTestKit';
import { sendEndTurnArgumentDescription, sendEndTurnConfirmation, sendEndTurnNotAppliedText, sentReplyRuleShortText, sentReplyRuleText } from '../scheduler/sentReplyRule';

/** The plan's budget for the always-loaded orchestration bullet of the Telegram instructions. */
const maxOrchestrationBulletLength = 450;

const secret = 'a'.repeat(64);
const threadAKey = keyToString(makeTelegramKey(-1001234567890, 11));
const threadBKey = keyToString(makeTelegramKey(-1001234567890, 22));
const nowMs = new Date(2026, 5, 6, 10, 0, 0).getTime();
const schedulerMcpStopTimeoutMs = 1_000;
/** How long a call cut by a stop may take to fail on the client: far below the SDK's 60 s request timeout. */
const inFlightCallFailureTimeoutMs = 5_000;
/** How long a test waits for a running call's response headers — an SSE response sends them within milliseconds of the call. */
const callHeadersWaitMs = 500;
/** The drain a test's stop gives a call that never ends: it is cut when the drain is over. */
const cutCallDrainMs = 200;
/** The calls a test holds while it stops the server: one keeps the drain open, the other ends inside it. */
const heldCallCount = 2;
/** How soon a call refused by a stopping server fails on its client — far below the drain the test holds open. */
const lateCallRefusalTimeoutMs = 1_000;
/** The drain a test's stop gives the calls it holds: long enough that what it checks happens while the drain is still open. */
const heldCallDrainMs = 5_000;
const incompleteRequestBody = '{"jsonrpc":"2.0"';
const linuxIt = process.platform === 'linux' ? it : it.skip;

interface IncompleteHttpRequest {
  request: ClientRequest;
  connected: Promise<void>;
}

function checkPromiseResolvesWithin(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => resolve(false), timeoutMs);
    promise.then(
      () => {
        clearTimeout(timeout);
        resolve(true);
      },
      (error: Error) => {
        clearTimeout(timeout);
        reject(error);
      },
    );
  });
}

function createIncompleteHttpRequest(port: number, token: string): IncompleteHttpRequest {
  const activeRequest = request({
    host: '127.0.0.1',
    port,
    path: '/mcp',
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      'Content-Length': (incompleteRequestBody.length + 1).toString(),
    },
  });
  // Destroying the request during test cleanup reports ECONNRESET asynchronously.
  activeRequest.on('error', () => {});
  const connected = new Promise<void>((resolve) => {
    activeRequest.once('socket', (socket) => {
      if (socket.connecting) socket.once('connect', resolve);
      else resolve();
    });
  });
  activeRequest.write(incompleteRequestBody);
  return { request: activeRequest, connected };
}

// ─── port resolution + reuse ─────────────────────────────────────────

describe('resolveSchedulerMcpPort', () => {
  it('an explicit env port wins over a persisted one', () => {
    assert.equal(resolveSchedulerMcpPort(4107, 5555), 4107);
  });
  it('reuses the persisted port when no env override is set', () => {
    assert.equal(resolveSchedulerMcpPort(defaultSchedulerMcpPort, 5555), 5555);
  });
  it('falls back to ephemeral (0) when neither env nor a persisted port exist', () => {
    assert.equal(resolveSchedulerMcpPort(defaultSchedulerMcpPort, undefined), defaultSchedulerMcpPort);
  });
  it('ignores a non-positive persisted port', () => {
    assert.equal(resolveSchedulerMcpPort(defaultSchedulerMcpPort, 0), defaultSchedulerMcpPort);
  });
});

describe('the bot-MCP tool digest (lifecycle plan L4)', () => {
  function createDigestDeps(): SchedulerMcpDeps {
    return {
      store: {} as SchedulerMcpDeps['store'],
      armJob: () => {},
      disarmJob: () => {},
      getThreadsForDirectory: () => [],
      getThreadAdapterName: () => 'claude',
      unpinMessages: async () => [],
      deleteMessage: async () => {},
      sendFilesToThread: async () => ({ ok: true, summary: 'unused', sentKinds: [] }),
      sendMessagesToThread: async () => ({ ok: true, summary: 'unused', undeliveredCount: 0, sentMessageIds: [], sentItems: [] }),
      closeQuestion: async () => 'unused',
      compactConversation: () => ({ ok: true, message: 'unused' }),
      answerRequest: async () => ({ ok: false, error: 'unused' }),
      whenSessionsRestored: async () => {},
      getSecret: async () => secret,
    };
  }

  it('is stable for one platform, differs between the Telegram and the neutral tool set, and is what the handle reports', () => {
    const deps = createDigestDeps();
    const telegram = getBotMcpToolDigest(deps, 'telegram', true);
    assert.equal(getBotMcpToolDigest(deps, 'telegram', true), telegram, 'deterministic');
    assert.notEqual(getBotMcpToolDigest(deps, 'jira', true), telegram, 'an issue gets the two neutral tools only');
    // The one difference from the neutral set: a Jira session's answer_request takes the comments it replies to.
    assert.notEqual(getBotMcpToolDigest(deps, 'jira', true), getBotMcpToolDigest(deps, null, true), 'a Jira session\'s answer_request has the reply field');
    assert.equal(getBotMcpToolDigest(deps, 'test', true), getBotMcpToolDigest(deps, null, true), 'any other platform gets the neutral set');
    assert.equal(createSchedulerMcpServer(deps).getToolDigest('telegram', true), telegram);
  });

  it('with the Jira connector\'s file port a Jira session gets its own send_file_to_user and the answer files — its digest moves, a Telegram topic\'s does not', () => {
    const without = createDigestDeps();
    const withPort: SchedulerMcpDeps = { ...without, sendJiraFiles: async () => ({ ok: false, error: 'unused' }) };
    assert.notEqual(getBotMcpToolDigest(withPort, 'jira', true), getBotMcpToolDigest(without, 'jira', true));
    assert.equal(getBotMcpToolDigest(withPort, 'telegram', true), getBotMcpToolDigest(without, 'telegram', true));
    const jiraTools = getBotMcpToolDefinitions(withPort, 'jira');
    assert.deepEqual(jiraTools.find((tool) => tool.name === 'send_file_to_user')?.inputKeys, ['as_file', 'caption', 'paths']);
    assert.deepEqual(jiraTools.find((tool) => tool.name === 'answer_request')?.inputKeys, ['body', 'files', 'kind', 'replyToCommentIds', 'requestId']);
  });

  it('C10: with the Jira connector\'s attachment port a Jira session gets its own tool set — its digest differs from the neutral one, no other platform\'s moves', () => {
    const without = createDigestDeps();
    const withPort: SchedulerMcpDeps = { ...without, fetchJiraAttachment: async () => ({ ok: false, error: 'unused' }) };
    assert.notEqual(getBotMcpToolDigest(withPort, 'jira', true), getBotMcpToolDigest(without, 'jira', true));
    assert.notEqual(getBotMcpToolDigest(withPort, 'jira', true), getBotMcpToolDigest(withPort, null, true));
    assert.equal(getBotMcpToolDigest(withPort, 'telegram', true), getBotMcpToolDigest(without, 'telegram', true));
    assert.equal(getBotMcpToolDigest(withPort, null, true), getBotMcpToolDigest(without, null, true));
  });

  it('the claude_profiles port adds its tool on EVERY platform (a child process is launched the same way everywhere), so each digest moves', () => {
    const without = createDigestDeps();
    const withPort: SchedulerMcpDeps = { ...without, listClaudeProfiles: async ({ model }) => ({ model, relevantBuckets: [], recommended: null, pickReason: 'none', nextAvailable: null, launchOrder: [], profiles: [] }) };
    for (const platform of ['telegram', 'jira', null] as const) {
      assert.notEqual(getBotMcpToolDigest(withPort, platform, true), getBotMcpToolDigest(without, platform, true), `${platform ?? 'neutral'} digest`);
    }
  });

  it('schedule_create teaches the worker watch: all three signals, the marker to touch before arming, the cron, an absolute run dir, never kill -0 alone', () => {
    const scheduleCreate = getBotMcpToolDefinitions(createDigestDeps(), 'telegram').find((definition) => definition.name === 'schedule_create');
    const description = scheduleCreate?.description ?? '';
    assert.ok(description.includes(`checkCommand \`${workerWatchCheckCommand}\``), description);
    assert.ok(description.includes(`cron \`${workerWatchCheckCron}\``));
    assert.ok(!description.includes('isPinSilent'), 'nothing a check posts is pinned, so the recipe has no pin argument');
    assert.match(description, /never the command/, 'the topic reads «worker finished» / «worker silent» / «running without a report»');
    assert.match(description, new RegExp(`the watch was armed ${workerWatchUnreportedMinutes} min ago \\(\`touch <run-dir>/${workerWatchArmedFileName}\` right before you arm it — a resumed worker's reused run dir too — and again when you looked and found the worker fine: the same check then passes and watches on, so do not arm a second one; a run dir without the file fails at once with exit 4`), 'the third signal, the file it counts from, and what to do when the worker is fine');
    assert.match(description, /a run dir without the file fails at once with exit 4/, 'a forgotten touch is not a silent gap, and has a code of its own');
    assert.match(description, /with its PID and run dir \(an absolute path\)/);
    assert.ok(description.includes(`\`${workerWatchStatusArguments}\``), 'the status arguments: the bot posts the topic\'s status lines');
    assert.match(description, /never arm a schedule of your own for status lines/);
    assert.match(description, /Never `kill -0` alone/);
  });

  it('a conversation with no scheduling tools is pointed at the orchestration add-on but gets no scheduling recipe', () => {
    const instructions = buildMcpServerInstructions(null, { isJiraAttachmentToolOffered: false, isJiraFileSendOffered: false, isTodoToolOffered: false, remoteRunRunnerLines: [] }, true);
    assert.ok(instructions.includes('`charness-orchestration`'));
    assert.ok(!instructions.includes(workerWatchCheckCommand));
    assert.doesNotMatch(instructions, /schedule_create/);
  });

  it('a Jira conversation is pointed at the add-on AND told to schedule: one scheduling bullet, the recipe pointer, no pin, no topic', () => {
    const instructions = buildMcpServerInstructions('jira', { isJiraAttachmentToolOffered: false, isJiraFileSendOffered: false, isTodoToolOffered: false, remoteRunRunnerLines: [] }, true);
    assert.ok(instructions.includes('`charness-orchestration`'));
    assert.match(instructions, /• Something must happen LATER, or you need a watchdog .* → schedule_create /);
    assert.match(instructions, /The bot posts nothing on the issue for it/);
    assert.match(instructions, /Not CronCreate \/ ScheduleWakeup/);
    assert.ok(!instructions.includes(workerWatchCheckCommand), 'the recipe itself stays in the tool description, as on Telegram');
    assert.doesNotMatch(instructions, /Telegram|topic|isPinSilent|pinned/i);
  });

  it('every bot tool the shipped skills name is one a bot session really gets', () => {
    const deps: SchedulerMcpDeps = {
      ...createDigestDeps(),
      fetchJiraAttachment: async () => ({ ok: false, error: 'unused' }),
      listClaudeProfiles: async ({ model }) => ({ model, relevantBuckets: [], recommended: null, pickReason: 'none', nextAvailable: null, launchOrder: [], profiles: [] }),
    };
    const offered = new Set((['telegram', 'jira'] as const).flatMap((platform) => getBotMcpToolDefinitions(deps, platform).map((definition) => definition.name)));
    const skillsDir = path.join(__dirname, '..', '..', 'agent-plugin', 'skills');
    const botToolPattern = /\b(?:schedule_[a-z]+|claude_profiles|answer_request|send_[a-z_]+_to_user|compact_conversation|close_question|jira_[a-z_]+)\b/g;
    for (const folder of fs.readdirSync(skillsDir)) {
      const text = fs.readFileSync(path.join(skillsDir, folder, 'SKILL.md'), 'utf8');
      for (const named of new Set(text.match(botToolPattern) ?? [])) {
        assert.ok(offered.has(named), `${folder} names ${named}, which no bot session gets`);
      }
    }
    assert.ok(offered.has('schedule_create') && offered.has('claude_profiles'), 'the tools the manager leans on');
  });

  it('the text an agent reads names a bot tool bare, or under the server name `charness` in either CLI\'s form — never under another server', () => {
    const deps: SchedulerMcpDeps = {
      ...createDigestDeps(),
      fetchJiraAttachment: async () => ({ ok: false, error: 'unused' }),
      sendJiraFiles: async () => ({ ok: false, error: 'unused' }),
      listClaudeProfiles: async ({ model }) => ({ model, relevantBuckets: [], recommended: null, pickReason: 'none', nextAvailable: null, launchOrder: [], profiles: [] }),
    };
    const offered: OptionalBotTools = { isJiraAttachmentToolOffered: true, isJiraFileSendOffered: true, isTodoToolOffered: true, remoteRunRunnerLines: [] };
    const toolNames = new Set((['telegram', 'jira', null] as const).flatMap((platform) => getBotMcpToolDefinitions(deps, platform).map((definition) => definition.name)));
    // Claude Code's form is `mcp__<server>__<tool>`, OpenCode's `<server>_<tool>`. The OpenCode pattern starts at the start of an
    // identifier (not inside one) and takes everything up to `_<tool>` as the server, underscores included — so `some_server_<tool>`
    // is caught — except `charness_<tool>` exactly and the Claude Code form of `charness`, which the first pattern judges.
    const claudeForm = /mcp__(?!charness__)/;
    const toolPattern = [...toolNames].join('|');
    const notIdentifier = '(?![A-Za-z0-9_])';
    const openCodeForm = new RegExp(
      `(?<![A-Za-z0-9_])(?!charness_(?:${toolPattern})${notIdentifier})(?!mcp__charness__)[A-Za-z][A-Za-z0-9_]*?_(?:${toolPattern})${notIdentifier}`,
    );
    const assertNamesToolsRightly = (text: string, where: string): void => {
      assert.doesNotMatch(text, claudeForm, `${where}: a Claude Code tool name under another server`);
      assert.doesNotMatch(text, openCodeForm, `${where}: an OpenCode tool name under another server`);
    };
    for (const platform of ['telegram', 'jira', null] as const) {
      assertNamesToolsRightly(buildMcpServerInstructions(platform, offered, true), `${platform ?? 'neutral'} instructions`);
      for (const definition of getBotMcpToolDefinitions(deps, platform)) {
        assertNamesToolsRightly(definition.description ?? '', `${platform ?? 'neutral'} ${definition.name} description`);
      }
    }
    const skillsDir = path.join(__dirname, '..', '..', 'agent-plugin', 'skills');
    for (const folder of fs.readdirSync(skillsDir)) {
      assertNamesToolsRightly(fs.readFileSync(path.join(skillsDir, folder, 'SKILL.md'), 'utf8'), `${folder} skill`);
    }
    // The rule itself: the two forms are told apart from a bare name and from `charness`.
    assert.match('x_schedule_create', openCodeForm);
    assert.match('someServer_answer_request', openCodeForm);
    assert.match('some_server_answer_request', openCodeForm, 'a server name with underscores');
    assert.match('use my_charness_schedule_create', openCodeForm, 'another server whose name ends in charness');
    assert.match('charness_extra_schedule_create', openCodeForm, 'another server whose name starts with charness_');
    assert.match('mcp__someServer__schedule_create', claudeForm);
    assert.doesNotMatch('send_file_to_user and schedule_create and charness_schedule_create and mcp__charness__todo_update', openCodeForm);
    assert.doesNotMatch('schedule_create and charness_schedule_create and mcp__charness__todo_update', claudeForm);
  });

  it('every claude_profiles input the shipped skills name is one the tool takes', () => {
    const deps: SchedulerMcpDeps = {
      ...createDigestDeps(),
      listClaudeProfiles: async ({ model }) => ({ model, relevantBuckets: [], recommended: null, pickReason: 'none', nextAvailable: null, launchOrder: [], profiles: [] }),
    };
    const takenInputs = getBotMcpToolDefinitions(deps, 'telegram').find((definition) => definition.name === 'claude_profiles')?.inputKeys ?? [];
    assert.deepEqual(takenInputs, ['currentProfile', 'full', 'isStoppedByLimit', 'lastRunEndedAt', 'model', 'resumeSessionId', 'role', 'threadKey', 'verbose']);
    const skillsDir = path.join(__dirname, '..', '..', 'agent-plugin', 'skills');
    // `verbose` is for debugging and `full` is taught by the repeat answer itself: no skill needs to teach them.
    const namedByTheSkills = takenInputs.filter((input) => input !== 'model' && input !== 'verbose' && input !== 'full');
    const namedInputs = new Set<string>();
    for (const folder of fs.readdirSync(skillsDir)) {
      const text = fs.readFileSync(path.join(skillsDir, folder, 'SKILL.md'), 'utf8');
      for (const input of namedByTheSkills) if (new RegExp(`\`${input}[\`:]`).test(text)) namedInputs.add(input);
      assert.doesNotMatch(text, /isStoppedBy(?!Limit)|currentProfil(?!e)/, `${folder} misspells a claude_profiles input`);
    }
    assert.deepEqual([...namedInputs].sort(), ['currentProfile', 'isStoppedByLimit', 'lastRunEndedAt', 'resumeSessionId', 'role', 'threadKey'], 'the skills teach the resume inputs, the role and the topic key of a shared folder');
  });

  it('the account rules have ONE home: the orchestration add-on says what to do when nothing is usable AND no account names when it frees up; the Claude delegate skill points there and repeats none of it', () => {
    const skillsDir = path.join(__dirname, '..', '..', 'agent-plugin', 'skills');
    const orchestration = fs.readFileSync(path.join(skillsDir, 'charness-orchestration', 'SKILL.md'), 'utf8');
    assert.match(orchestration, /`none\s+usable`\s+with\s+no\s+instant/, 'it covers a nothing-usable answer that names no instant');
    assert.match(orchestration, /native\s+question/, 'it sends the user a native question');
    assert.match(orchestration, /30\s+minutes/, 'it schedules the retry');
    const delegate = fs.readFileSync(path.join(skillsDir, 'charness-delegate-claude', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
    assert.ok(delegate.includes('`charness-orchestration` § Accounts and usage limits'), 'it points at the one home');
    assert.doesNotMatch(delegate, /nextAvailable|isStoppedByLimit|currentProfile|recommended/, 'the account rules are not repeated');
  });

  it('changes when the instructions change or a tool is added, renamed, re-described or re-shaped; registration order does not matter', () => {
    const base = [
      { name: 'answer_request', title: 'Answer a request', description: 'Send your answer', inputKeys: ['body', 'kind', 'requestId'] },
      { name: 'compact_conversation', title: 'Compact', description: 'Compact this conversation', inputKeys: ['reason'] },
    ];
    const instructions = 'Use these tools.';
    const digest = buildBotMcpToolDigest(instructions, base);
    assert.equal(buildBotMcpToolDigest(instructions, [base[1], base[0]]), digest, 'order-independent');
    assert.notEqual(buildBotMcpToolDigest(instructions, [...base, { name: 'schedule_list', title: 'List', description: 'List', inputKeys: [] }]), digest, 'a tool added');
    assert.notEqual(buildBotMcpToolDigest(instructions, [{ ...base[0], name: 'answer' }, base[1]]), digest, 'a tool renamed');
    assert.notEqual(buildBotMcpToolDigest(instructions, [{ ...base[0], description: 'Send your answer, please' }, base[1]]), digest, 'a description changed');
    assert.notEqual(buildBotMcpToolDigest(instructions, [{ ...base[0], inputKeys: ['body', 'kind'] }, base[1]]), digest, 'a parameter dropped');
    assert.notEqual(buildBotMcpToolDigest('Use these tools, please.', base), digest, 'the connect-time instructions changed');
  });
});

describe('createSchedulerMcpServer port binding', () => {
  const retryDelayMs = 10;
  const spentRetryCount = 3;
  const unspentRetryCount = 100;
  /** A product that stops retrying or never reports must fail these cases, not hang the run. */
  const testTimeoutMs = 10_000;
  /** Long enough for a retry still running after a stop() to have bound the freed port. */
  const settleWaitMs = 500;

  afterEach(() => {
    mock.restoreAll();
  });

  function checkIsPortListening(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const socket = connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve(true);
      });
      socket.once('error', () => resolve(false));
    });
  }

  function createBindingDeps(port: number, portBindRetry: SchedulerMcpDeps['portBindRetry']): SchedulerMcpDeps {
    return {
      store: {} as SchedulerMcpDeps['store'],
      armJob: () => {},
      disarmJob: () => {},
      getThreadsForDirectory: () => [],
      getThreadAdapterName: () => 'claude',
      unpinMessages: async () => [],
      deleteMessage: async () => {},
      sendFilesToThread: async () => ({ ok: true, summary: 'unused', sentKinds: [] }),
      sendMessagesToThread: async () => ({ ok: true, summary: 'unused', undeliveredCount: 0, sentMessageIds: [], sentItems: [] }),
      closeQuestion: async () => 'unused',
      compactConversation: () => ({ ok: true, message: 'unused' }),
      answerRequest: async () => ({ ok: false, error: 'unused' }),
      whenSessionsRestored: async () => {},
      getSecret: async () => secret,
      port,
      portBindRetry,
    };
  }

  it('waits for a port as long as the longest stop of the bot before, which may still hold it', () => {
    const waitMs = schedulerMcpBindRetryCount * schedulerMcpBindRetryDelayMs;
    assert.ok(waitMs >= DEFAULT_WATCHDOG_MS + watchdogSaveMaxMs, `waits ${waitMs} ms`);
  });

  it('retries a port that is in use a bounded number of times, then falls back to an ephemeral one and says what that costs', { timeout: testTimeoutMs }, async () => {
    const holder = await holdPort(0);
    const listen = mock.method(Server.prototype, 'listen');
    const warn = mock.method(console, 'warn', () => {});
    const error = mock.method(console, 'error', () => {});
    const handle = createSchedulerMcpServer(createBindingDeps(holder.port, { count: spentRetryCount, delayMs: retryDelayMs }));
    try {
      await handle.start();
      assert.ok(handle.port > 0, 'a port was bound');
      assert.notEqual(handle.port, holder.port, 'did not bind the occupied port');
      assert.deepEqual(
        listen.mock.calls.map((call) => call.arguments[0]),
        [...Array<number>(spentRetryCount + 1).fill(holder.port), 0],
        'the requested port is tried once and retried the allowed number of times, then one ephemeral listen',
      );
      assert.equal(warn.mock.callCount(), 1, 'one line for the whole wait, not one per retry');
      assert.equal(error.mock.callCount(), 1);
      assert.match(error.mock.calls[0].arguments[0], new RegExp(`port ${holder.port} is still in use`));
      assert.match(error.mock.calls[0].arguments[0], /Claude session that was already running keeps the MCP address of its launch .*loses the bot's tools/);
    } finally {
      await handle.stop();
      await holder.release();
    }
  });

  it('binds the requested port once its holder lets go during the retries: no fallback, no error', { timeout: testTimeoutMs }, async () => {
    const holder = await holdPort(0);
    // The first conflict is the cue to let go, so the test does not depend on a clock.
    const warn = mock.method(console, 'warn', () => {
      void holder.release();
    });
    const error = mock.method(console, 'error', () => {});
    const handle = createSchedulerMcpServer(createBindingDeps(holder.port, { count: unspentRetryCount, delayMs: retryDelayMs }));
    try {
      await handle.start();
      assert.equal(handle.port, holder.port, 'the port every launched session points at');
      assert.match(warn.mock.calls[0].arguments[0], new RegExp(`port ${holder.port} is in use; retrying`));
      assert.equal(error.mock.callCount(), 0);
    } finally {
      await handle.stop();
      await holder.release();
    }
  });

  it('a stop() during the wait leaves nothing bound afterwards, and start() fails instead of hanging', { timeout: testTimeoutMs }, async () => {
    const holder = await holdPort(0);
    const listen = mock.method(Server.prototype, 'listen');
    const conflictSeen = new Promise<void>((resolve) => {
      mock.method(console, 'warn', () => resolve());
    });
    mock.method(console, 'error', () => {});
    const handle = createSchedulerMcpServer(createBindingDeps(holder.port, { count: unspentRetryCount, delayMs: retryDelayMs }));
    const starting = handle.start().then(() => 'bound', () => 'refused');
    await conflictSeen;
    await handle.stop();
    // Free now: a retry that still ran would bind it and leave a listener nobody can stop.
    await holder.release();
    const settleDeadline = new Promise<string>((resolve) => setTimeout(() => resolve('still waiting'), settleWaitMs));
    assert.equal(await Promise.race([starting, settleDeadline]), 'refused');
    assert.equal(await checkIsPortListening(holder.port), false, 'no listener was left on the requested port');
    assert.equal(listen.mock.calls.filter((call) => call.arguments[0] === holder.port).length, 1, 'the requested port was not retried after the stop');
  });
});

// ─── cancellation correlation lifecycle ─────────────────────────────

describe('scheduler MCP cancellation correlation lifecycle', () => {
  const clientIdentity = 'token:verified-token:client:test-client';
  let currentTimeMs = 1_000;

  const invalidMaxTombstoneCases = [
    { label: 'zero', value: 0 },
    { label: 'negative', value: -1 },
    { label: 'fractional', value: 1.5 },
    { label: 'NaN', value: Number.NaN },
    { label: 'Infinity', value: Number.POSITIVE_INFINITY },
    { label: 'unsafe integer', value: Number.MAX_SAFE_INTEGER + 1 },
  ];

  function getNowMs(): number {
    return currentTimeMs;
  }

  beforeEach(() => {
    currentTimeMs = 1_000;
  });

  for (const invalidCase of invalidMaxTombstoneCases) {
    it(`rejects a ${invalidCase.label} maxTombstones bound`, () => {
      assert.throws(
        () => createSchedulerMcpCancellationLifecycle({
          getNowMs,
          maxTombstones: invalidCase.value,
        }),
        /maxTombstones must be a positive safe integer/,
      );
    });
  }

  it('expires a pending cancellation before a later request registers', () => {
    const lifecycle = createSchedulerMcpCancellationLifecycle({ getNowMs });
    lifecycle.cancelRequest(clientIdentity, 41, 'cancel before registration');
    currentTimeMs += schedulerMcpPendingCancellationTtlMs;

    const requestRegistration = lifecycle.registerRequest(clientIdentity, 41);
    assert.equal(requestRegistration.controller.signal.aborted, false);
    requestRegistration.unregister();
  });

  it('bounds pending cancellations and evicts the oldest tombstone first', () => {
    assert.equal(schedulerMcpPendingCancellationMax, 1_000, 'production keeps the 1,000-entry bound');
    const lifecycle = createSchedulerMcpCancellationLifecycle({
      getNowMs,
      maxTombstones: 2,
    });
    lifecycle.cancelRequest(clientIdentity, 1, 'oldest');
    lifecycle.cancelRequest(clientIdentity, 2, 'middle');
    lifecycle.cancelRequest(clientIdentity, 3, 'newest');

    const oldest = lifecycle.registerRequest(clientIdentity, 1);
    const middle = lifecycle.registerRequest(clientIdentity, 2);
    const newest = lifecycle.registerRequest(clientIdentity, 3);
    assert.equal(oldest.controller.signal.aborted, false, 'the oldest pending cancellation must be evicted');
    assert.equal(middle.controller.signal.aborted, true);
    assert.equal(newest.controller.signal.aborted, true);
    oldest.unregister();
    middle.unregister();
    newest.unregister();
  });

  it('isolates pending cancellations by token, client, and typed request ID', () => {
    const lifecycle = createSchedulerMcpCancellationLifecycle({ getNowMs });
    lifecycle.cancelRequest(clientIdentity, 7, 'exact correlation only');

    const otherToken = lifecycle.registerRequest('token:other-token:client:test-client', 7);
    const otherClient = lifecycle.registerRequest('token:verified-token:client:other-client', 7);
    const stringId = lifecycle.registerRequest(clientIdentity, '7');
    const exactMatch = lifecycle.registerRequest(clientIdentity, 7);
    assert.equal(otherToken.controller.signal.aborted, false);
    assert.equal(otherClient.controller.signal.aborted, false);
    assert.equal(stringId.controller.signal.aborted, false);
    assert.equal(exactMatch.controller.signal.aborted, true);
    otherToken.unregister();
    otherClient.unregister();
    stringId.unregister();
    exactMatch.unregister();
  });

  it('expires a recent completion before an unmatched cancellation arrives', () => {
    const lifecycle = createSchedulerMcpCancellationLifecycle({ getNowMs });
    const completed = lifecycle.registerRequest(clientIdentity, 51);
    completed.markTerminal();
    completed.unregister();
    currentTimeMs += schedulerMcpPendingCancellationTtlMs;

    lifecycle.cancelRequest(clientIdentity, 51, 'late cancellation after completion expiry');
    const laterRequest = lifecycle.registerRequest(clientIdentity, 51);
    assert.equal(laterRequest.controller.signal.aborted, true, 'the expired completion must not suppress cancellation');
    laterRequest.unregister();
  });

  it('cancels an active reused request even while a recent completion remains', () => {
    const lifecycle = createSchedulerMcpCancellationLifecycle({ getNowMs });
    const completed = lifecycle.registerRequest(clientIdentity, 52);
    completed.markTerminal();
    completed.unregister();

    const reused = lifecycle.registerRequest(clientIdentity, 52);
    assert.equal(reused.controller.signal.aborted, false);
    lifecycle.cancelRequest(clientIdentity, 52, 'cancel active reused generation');
    assert.equal(reused.controller.signal.aborted, true, 'an active controller must take precedence over a tombstone');
    reused.unregister();
  });

  it('ignores a late cancellation for an inactive recently completed request', () => {
    const lifecycle = createSchedulerMcpCancellationLifecycle({ getNowMs });
    const completed = lifecycle.registerRequest(clientIdentity, 53);
    completed.markTerminal();
    completed.unregister();

    lifecycle.cancelRequest(clientIdentity, 53, 'late cancellation for completed generation');
    const reused = lifecycle.registerRequest(clientIdentity, 53);
    assert.equal(reused.controller.signal.aborted, false, 'late cancellation must not create a pending tombstone');
    reused.unregister();
  });

  it('does not refresh recent-completion expiry when terminal marking repeats', () => {
    const lifecycle = createSchedulerMcpCancellationLifecycle({ getNowMs });
    const completed = lifecycle.registerRequest(clientIdentity, 54);
    const terminalTimeMs = currentTimeMs;
    completed.markTerminal();
    currentTimeMs += 1;
    completed.markTerminal();
    completed.unregister();
    currentTimeMs = terminalTimeMs + schedulerMcpPendingCancellationTtlMs;

    lifecycle.cancelRequest(clientIdentity, 54, 'late cancellation after original terminal expiry');
    const reused = lifecycle.registerRequest(clientIdentity, 54);
    assert.equal(reused.controller.signal.aborted, true, 'repeated terminal marking must not extend the tombstone TTL');
    reused.unregister();
  });

  it('bounds recent completions and evicts the oldest tombstone first', () => {
    const lifecycle = createSchedulerMcpCancellationLifecycle({
      getNowMs,
      maxTombstones: 2,
    });
    for (const requestId of [61, 62, 63]) {
      const registration = lifecycle.registerRequest(clientIdentity, requestId);
      registration.markTerminal();
      registration.unregister();
    }

    lifecycle.cancelRequest(clientIdentity, 62, 'retained completion suppresses this inactive cancellation');
    lifecycle.cancelRequest(clientIdentity, 61, 'oldest completion was evicted');
    const oldestReused = lifecycle.registerRequest(clientIdentity, 61);
    const retainedReused = lifecycle.registerRequest(clientIdentity, 62);
    assert.equal(oldestReused.controller.signal.aborted, true);
    assert.equal(retainedReused.controller.signal.aborted, false, 'the retained completion must suppress a late cancellation');
    oldestReused.unregister();
    retainedReused.unregister();
  });
});

// ─── token helpers ───────────────────────────────────────────────────

describe('scheduler MCP token', () => {
  it('round-trips a thread scope', () => {
    const scope: SchedulerScope = { kind: 'thread', threadKey: threadAKey };
    const token = buildSchedulerMcpToken(secret, scope);
    assert.deepEqual(verifySchedulerMcpToken(secret, token), scope);
  });

  it('round-trips a dir scope', () => {
    const scope: SchedulerScope = { kind: 'dir', directory: '/work/project-x' };
    const token = buildSchedulerMcpToken(secret, scope);
    assert.deepEqual(verifySchedulerMcpToken(secret, token), scope);
  });

  it('rejects a tampered signature', () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const [scopeB64, sig] = token.split('.');
    // Flip the last hex char of the signature.
    const lastChar = sig[sig.length - 1];
    const flipped = sig.slice(0, -1) + (lastChar === '0' ? '1' : '0');
    assert.equal(verifySchedulerMcpToken(secret, `${scopeB64}.${flipped}`), null);
  });

  it('rejects a tampered scope (signature no longer matches)', () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const sig = token.split('.')[1];
    const forgedScope = Buffer.from(`thread:${threadBKey}`, 'utf8').toString('base64url');
    assert.equal(verifySchedulerMcpToken(secret, `${forgedScope}.${sig}`), null);
  });

  it('rejects a wrong secret', () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    assert.equal(verifySchedulerMcpToken('b'.repeat(64), token), null);
  });

  it('rejects malformed tokens', () => {
    assert.equal(verifySchedulerMcpToken(secret, 'no-dot'), null);
    assert.equal(verifySchedulerMcpToken(secret, '.onlysig'), null);
    assert.equal(verifySchedulerMcpToken(secret, 'onlyscope.'), null);
    assert.equal(verifySchedulerMcpToken(secret, ''), null);
  });

  it('uses a constant-time compare (timingSafeEqual), per source', () => {
    // Load-bearing static check: a plain === compare would be a timing oracle on
    // the HMAC. Assert the implementation imports and calls timingSafeEqual.
    const source = fs.readFileSync(path.join(__dirname, '..', 'scheduler', 'mcpSurface.ts'), 'utf8');
    assert.match(source, /timingSafeEqual/);
    assert.match(source, /import\s*\{[^}]*timingSafeEqual[^}]*\}\s*from\s*'node:crypto'/);
  });

  it('serialize / parse scope round-trip and reject junk', () => {
    assert.equal(serializeSchedulerScope({ kind: 'thread', threadKey: threadAKey }), `thread:${threadAKey}`);
    assert.equal(serializeSchedulerScope({ kind: 'dir', directory: '/d' }), 'dir:/d');
    assert.deepEqual(parseSchedulerScope(`thread:${threadAKey}`), { kind: 'thread', threadKey: threadAKey });
    assert.deepEqual(parseSchedulerScope('dir:/x'), { kind: 'dir', directory: '/x' });
    assert.equal(parseSchedulerScope('bogus:x'), null);
    assert.equal(parseSchedulerScope('nocolon'), null);
    assert.equal(parseSchedulerScope('thread:'), null);
  });
});

describe('getSchedulerMcpPort', () => {
  const original = process.env.SCHEDULER_MCP_PORT;
  afterEach(() => {
    if (original === undefined) delete process.env.SCHEDULER_MCP_PORT;
    else process.env.SCHEDULER_MCP_PORT = original;
  });
  it('uses an ephemeral port when unset / invalid, and accepts explicit ports', () => {
    delete process.env.SCHEDULER_MCP_PORT;
    assert.equal(getSchedulerMcpPort(), defaultSchedulerMcpPort);
    process.env.SCHEDULER_MCP_PORT = 'nope';
    assert.equal(getSchedulerMcpPort(), defaultSchedulerMcpPort);
    process.env.SCHEDULER_MCP_PORT = '0';
    assert.equal(getSchedulerMcpPort(), 0);
    process.env.SCHEDULER_MCP_PORT = '5099';
    assert.equal(getSchedulerMcpPort(), 5099);
  });
});

// ─── spec building ───────────────────────────────────────────────────

describe('buildSpecFromCreateArgs', () => {
  it('builds a cron spec', () => {
    const result = buildSpecFromCreateArgs({ cron: '0 9 * * *' }, nowMs);
    assert.ok(result.ok);
    assert.deepEqual(result.spec, { kind: 'cron', cronExpr: '0 9 * * *' });
  });

  it('builds a cron N-times spec via repeatCount', () => {
    const result = buildSpecFromCreateArgs({ cron: '0 9 * * *', repeatCount: 3 }, nowMs);
    assert.ok(result.ok);
    assert.deepEqual(result.spec, { kind: 'cron', cronExpr: '0 9 * * *', remainingRuns: 3 });
  });

  it('builds a once spec', () => {
    const future = new Date(nowMs + 60_000).toISOString();
    const result = buildSpecFromCreateArgs({ onceAt: future }, nowMs);
    assert.ok(result.ok);
    assert.deepEqual(result.spec, { kind: 'once', onceAtIso: future });
  });

  it('rejects cron + onceAt together, with the recipe hint', () => {
    const future = new Date(nowMs + 5 * 60_000).toISOString();
    const result = buildSpecFromCreateArgs({ cron: '0 9 * * *', onceAt: future }, nowMs);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /not both/);
      assert.match(result.error, /Recipes/);
    }
  });

  it('rejects neither cron nor onceAt, with the recipe hint', () => {
    const result = buildSpecFromCreateArgs({}, nowMs);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.match(result.error, /exactly one/);
      assert.match(result.error, /Recipes/);
    }
  });

  // The live bug: the agent reached for repeatCount:1 to mean "run once". That is
  // now ACCEPTED (a one-shot always runs once) — repeatCount is ignored, not an error.
  it('ignores repeatCount:1 on a one-shot (the natural "run once" call)', () => {
    const future = new Date(nowMs + 60_000).toISOString();
    const result = buildSpecFromCreateArgs({ onceAt: future, repeatCount: 1 }, nowMs);
    assert.ok(result.ok);
    assert.deepEqual(result.spec, { kind: 'once', onceAtIso: future });
    assert.match(result.note ?? '', /ignored/i);
  });

  it('ignores an absurd repeatCount on a one-shot', () => {
    const future = new Date(nowMs + 60_000).toISOString();
    const result = buildSpecFromCreateArgs({ onceAt: future, repeatCount: 8842354424542 }, nowMs);
    assert.ok(result.ok);
    assert.deepEqual(result.spec, { kind: 'once', onceAtIso: future });
  });

  it('treats an empty-string cron on a one-shot as omitted', () => {
    const future = new Date(nowMs + 60_000).toISOString();
    const result = buildSpecFromCreateArgs({ onceAt: future, cron: '' }, nowMs);
    assert.ok(result.ok);
    assert.deepEqual(result.spec, { kind: 'once', onceAtIso: future });
    assert.equal(result.note, undefined);
  });

  it('treats an empty/whitespace onceAt on a cron as omitted', () => {
    const result = buildSpecFromCreateArgs({ cron: '0 9 * * *', onceAt: '   ' }, nowMs);
    assert.ok(result.ok);
    assert.deepEqual(result.spec, { kind: 'cron', cronExpr: '0 9 * * *' });
  });

  it('surfaces a bad cron message', () => {
    const result = buildSpecFromCreateArgs({ cron: 'not a cron' }, nowMs);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /cron/i);
  });

  it('rejects a too-frequent cron (min interval)', () => {
    const result = buildSpecFromCreateArgs({ cron: '* * * * *' }, nowMs);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /too often|minimum/i);
  });

  it('rejects a past one-shot', () => {
    const past = new Date(nowMs - 60_000).toISOString();
    const result = buildSpecFromCreateArgs({ onceAt: past }, nowMs);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /past/i);
  });
});

// ─── thread resolution ───────────────────────────────────────────────

describe('resolveTargetThreadKey', () => {
  const noThreads = () => [];

  it('thread scope resolves to its own thread', () => {
    const result = resolveTargetThreadKey({ kind: 'thread', threadKey: threadAKey }, undefined, noThreads);
    assert.deepEqual(result, { ok: true, threadKey: threadAKey });
  });

  it('thread scope accepts a matching threadKey arg', () => {
    const result = resolveTargetThreadKey({ kind: 'thread', threadKey: threadAKey }, threadAKey, noThreads);
    assert.deepEqual(result, { ok: true, threadKey: threadAKey });
  });

  it('thread scope rejects a mismatching threadKey arg', () => {
    const result = resolveTargetThreadKey({ kind: 'thread', threadKey: threadAKey }, threadBKey, noThreads);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /does not match/);
  });

  it('dir scope with 0 bound threads errors', () => {
    const result = resolveTargetThreadKey({ kind: 'dir', directory: '/d' }, undefined, () => []);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /no thread is bound/);
  });

  it('dir scope with exactly 1 bound thread is implicit', () => {
    const result = resolveTargetThreadKey({ kind: 'dir', directory: '/d' }, undefined, () => [threadAKey]);
    assert.deepEqual(result, { ok: true, threadKey: threadAKey });
  });

  it('dir scope with >1 bound thread requires threadKey', () => {
    const result = resolveTargetThreadKey({ kind: 'dir', directory: '/d' }, undefined, () => [threadAKey, threadBKey]);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /2 bound threads/);
  });

  it('dir scope with >1 bound thread accepts a valid threadKey', () => {
    const result = resolveTargetThreadKey({ kind: 'dir', directory: '/d' }, threadBKey, () => [threadAKey, threadBKey]);
    assert.deepEqual(result, { ok: true, threadKey: threadBKey });
  });

  it('dir scope rejects a threadKey not bound to the directory', () => {
    const result = resolveTargetThreadKey({ kind: 'dir', directory: '/d' }, threadBKey, () => [threadAKey]);
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /not bound/);
  });
});

// ─── end-to-end over real HTTP ───────────────────────────────────────

interface ServerFixture {
  handle: SchedulerMcpHandle;
  store: StateStore;
  armed: ScheduleRecord[];
  disarmed: string[];
  boundThreads: Map<string, string[]>;
  fileWorkDir: string;
  fileSendGatewayCalls: Array<RecordedFileSendGatewayCall<string>>;
  recordedMessageIds: number[];
  fileSendCalls: Array<{ threadKey: string; options: SendFilesToThreadOptions }>;
  fileSendHandler: { current: SendFilesToThread };
  messageSendCalls: Array<{ threadKey: string; options: SendMessagesToThreadOptions }>;
  /** How long the client of each `answer_request` call waits, as the server read it. */
  answerWaits: Array<number | undefined>;
  messageSendHandler: { current: SendMessagesToThread };
  /** What each `claude_profiles` call asked for (`null` = omitted). */
  claudeProfilesCalls: ClaudeProfilesQuery[];
  /** The memo the surface keys the `claude_profiles` repeat on (what the composition root forgets with an agent's context). */
  claudeProfilesAnswers: ClaudeProfilesAnswerMemo;
  /** Every `unpinMessages` call the surface made (schedule_cancel of a check that pinned alerts). */
  unpinCalls: Array<{ threadKey: string; messageIds: number[] }>;
  /** The message ids the `unpinMessages` port reports as STILL pinned (Telegram did not answer): the test fills it, empty by default. */
  stillPinnedMessageIds: number[];
  /** Every `deleteMessage` call the surface made (schedule_cancel of a check that had a status line). */
  deleteCalls: Array<{ threadKey: string; messageId: number }>;
}

const mcpSingleMessageId = 301;
const mcpAlbumMessageIds = [401, 402];

/** Header-only PNGs small enough for Telegram's photo path to keep as they are. */
const insidePhotoBytes = createPngBytes(320, 240);
const chartPhotoBytes = createPngBytes(640, 480);
const mcpSingleMessageIds = {
  sendPhoto: mcpSingleMessageId,
  sendAnimation: mcpSingleMessageId,
  sendVideo: mcpSingleMessageId,
  sendDocument: mcpSingleMessageId,
};

async function buildClient(
  port: number,
  token: string | null,
  clientId?: string,
  clientIdHeader: string = schedulerMcpClientIdHeader,
  extraHeaders: Record<string, string> = {},
): Promise<Client> {
  const client = new Client({ name: 'test-agent', version: '1.0.0' });
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}`, ...extraHeaders } : { ...extraHeaders };
  if (clientId !== undefined) headers[clientIdHeader] = clientId;
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers },
  });
  await client.connect(transport);
  return client;
}

function sendCancellationNotification(
  port: number,
  token: string,
  clientId: string,
  requestId: number,
  reason = 'pre-cancelled by test',
): Promise<void> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId, reason },
  });
  return new Promise((resolve, reject) => {
    const cancellationRequest = request({
      host: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        [schedulerMcpClientIdHeader]: clientId,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Content-Length': Buffer.byteLength(body).toString(),
      },
    }, (response) => {
      response.resume();
      response.once('end', () => {
        if ((response.statusCode ?? 500) >= 400) {
          reject(new Error(`cancellation notification failed with ${response.statusCode}`));
          return;
        }
        resolve();
      });
    });
    cancellationRequest.once('error', reject);
    cancellationRequest.end(body);
  });
}

interface RawHttpResponse {
  statusCode: number;
  body: string;
}

interface RawFileSendCall {
  request: ClientRequest;
  response: Promise<RawHttpResponse>;
}

function startRawFileSendCall(
  port: number,
  token: string,
  clientId: string,
  requestId: number,
  filePath: string,
): RawFileSendCall {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: requestId,
    method: 'tools/call',
    params: {
      name: 'send_file_to_user',
      arguments: { paths: [filePath] },
    },
  });
  let resolveResponse = (_response: RawHttpResponse): void => {};
  let rejectResponse = (_error: Error): void => {};
  const response = new Promise<RawHttpResponse>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const fileSendRequest = request({
    host: '127.0.0.1',
    port,
    path: '/mcp',
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      [schedulerMcpClientIdHeader]: clientId,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      'Content-Length': Buffer.byteLength(body).toString(),
    },
  }, (incomingResponse) => {
    const chunks: string[] = [];
    incomingResponse.setEncoding('utf8');
    incomingResponse.on('data', (chunk: string) => chunks.push(chunk));
    incomingResponse.once('end', () => {
      resolveResponse({
        statusCode: incomingResponse.statusCode ?? 500,
        body: chunks.join(''),
      });
    });
  });
  fileSendRequest.once('error', rejectResponse);
  fileSendRequest.end(body);
  return { request: fileSendRequest, response };
}

/** A raw `send_messages_to_user` call over `agent` (no MCP client: the test decides which connection carries it). */
/**
 * @name RawMessageSendConnection
 * @description What carries a raw call: an {@link Agent} (its pool decides the connection), or a socket the test opened itself.
 * `onSocket` hears the socket the call went out on.
 */
interface RawMessageSendConnection {
  agent?: Agent;
  socket?: Socket;
  onSocket?: (socket: Socket) => void;
}

/** A raw call's response, with its `Connection` header. */
interface RawMessageSendResponse extends RawHttpResponse {
  connectionHeader: string | undefined;
}

function startRawMessageSendCall(port: number, token: string, requestId: number, connection: RawMessageSendConnection): Promise<RawMessageSendResponse> {
  const body = JSON.stringify({
    jsonrpc: '2.0',
    id: requestId,
    method: 'tools/call',
    params: { name: 'send_messages_to_user', arguments: { messages: ['hello'] } },
  });
  const { socket, agent, onSocket } = connection;
  return new Promise<RawMessageSendResponse>((resolve, reject) => {
    const messageSendRequest = request({
      host: '127.0.0.1',
      port,
      path: '/mcp',
      method: 'POST',
      ...(socket === undefined ? { agent } : { createConnection: () => socket }),
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'Content-Length': Buffer.byteLength(body).toString(),
      },
    }, (incomingResponse) => {
      const chunks: string[] = [];
      incomingResponse.setEncoding('utf8');
      incomingResponse.on('data', (chunk: string) => chunks.push(chunk));
      incomingResponse.once('end', () => resolve({
        statusCode: incomingResponse.statusCode ?? 500,
        body: chunks.join(''),
        connectionHeader: incomingResponse.headers.connection,
      }));
    });
    if (onSocket) messageSendRequest.once('socket', onSocket);
    messageSendRequest.once('error', reject);
    messageSendRequest.end(body);
  });
}

/**
 * Issue a bare `GET /mcp` and resolve once the response has ENDED. A response
 * that never ends (the standalone SSE stream this server must not open) leaves
 * the promise pending, so the test times out instead of passing vacuously.
 */
function getMcpEndpoint(port: number, token: string | null): Promise<RawHttpResponse & { contentType: string }> {
  const headers: Record<string, string> = { Accept: 'text/event-stream' };
  if (token) headers.Authorization = `Bearer ${token}`;
  return new Promise((resolve, reject) => {
    const getRequest = request({ host: '127.0.0.1', port, path: '/mcp', method: 'GET', headers }, (response) => {
      const chunks: string[] = [];
      response.setEncoding('utf8');
      response.on('data', (chunk: string) => chunks.push(chunk));
      response.once('end', () => {
        resolve({
          statusCode: response.statusCode ?? 500,
          body: chunks.join(''),
          contentType: response.headers['content-type'] ?? '',
        });
      });
    });
    getRequest.once('error', reject);
    getRequest.end();
  });
}

/** First text content block of a tool result. */
function firstText(result: Awaited<ReturnType<Client['callTool']>>): string {
  const parsedResult = CallToolResultSchema.parse(result);
  const block = parsedResult.content.find((content) => content.type === 'text');
  return block?.text ?? '';
}

/** The «next: …» stamp a creation line carries: the job's first run as the instance-local date and time. */
function getExpectedNextStamp(record: ScheduleRecord): string {
  assert.notEqual(record.nextRunAt, null, 'a cron has a next run');
  return formatLocalDateAndClock(record.nextRunAt ?? 0);
}

describe('scheduler MCP server end-to-end (real HTTP)', () => {
  let fakeHome: string;
  let originalHome: string | undefined;
  let fixture: ServerFixture;

  async function startFixture(): Promise<ServerFixture> {
    const dataDir = path.join(fakeHome, '.charness');
    fs.mkdirSync(dataDir, { recursive: true });
    const store = new StateStore(dataDir, { saveDebounceMs: 20 });
    await store.init();

    const armed: ScheduleRecord[] = [];
    const disarmed: string[] = [];
    const boundThreads = new Map<string, string[]>();
    const fileWorkDir = path.join(fakeHome, 'bound-project');
    fs.mkdirSync(fileWorkDir);
    const fileSendGatewayCalls: Array<RecordedFileSendGatewayCall<string>> = [];
    const recordedMessageIds: number[] = [];
    const defaultSendFilesToThread = createSendFilesToThread({
      resolveTargetAndWorkDir: (threadKey) =>
        threadKey === threadAKey
          ? { ok: true, target: threadKey, workDir: fileWorkDir }
          : { ok: false, error: `invalid threadKey "${threadKey}"` },
      gateway: createFileSendTestRecorderGateway(fileSendGatewayCalls, {
        singleMessageIds: mcpSingleMessageIds,
        albumMessageIds: mcpAlbumMessageIds,
      }),
      recordMessageIds: async (_target, messageIds) => {
        recordedMessageIds.push(...messageIds);
      },
    });
    const fileSendCalls: Array<{ threadKey: string; options: SendFilesToThreadOptions }> = [];
    const fileSendHandler = { current: defaultSendFilesToThread };
    const sendFilesToThread: SendFilesToThread = (threadKey, options) => {
      fileSendCalls.push({ threadKey, options });
      return fileSendHandler.current(threadKey, options);
    };

    // Record the FULL options (per-item objects + authorizedWorkDir) so the
    // MCP-layer mapping in registerMessageSendTool (`as_file`→`asFile`, dir-scope
    // `authorizedWorkDir` injection) is observable at this boundary.
    const messageSendCalls: Array<{ threadKey: string; options: SendMessagesToThreadOptions }> = [];
    const answerWaits: Array<number | undefined> = [];
    const claudeProfilesCalls: ClaudeProfilesQuery[] = [];
    const claudeProfilesAnswers = createClaudeProfilesAnswerMemo();
    const unpinCalls: Array<{ threadKey: string; messageIds: number[] }> = [];
    const stillPinnedMessageIds: number[] = [];
    const deleteCalls: Array<{ threadKey: string; messageId: number }> = [];
    const defaultSendMessagesToThread: SendMessagesToThread = async (threadKey, options) => {
      if (threadKey !== threadAKey) return { ok: false, error: `invalid threadKey "${threadKey}"` };
      return { ok: true, summary: `Delivered ${options.messages.length} messages to the topic.`, undeliveredCount: 0, sentMessageIds: [], sentItems: [] };
    };
    const messageSendHandler = { current: defaultSendMessagesToThread };
    const sendMessagesToThread: SendMessagesToThread = (threadKey, options) => {
      messageSendCalls.push({ threadKey, options });
      return messageSendHandler.current(threadKey, options);
    };

    const deps: SchedulerMcpDeps = {
      store,
      armJob: (record) => armed.push(record),
      disarmJob: (jobId) => disarmed.push(jobId),
      getThreadsForDirectory: (directory) => boundThreads.get(directory) ?? [],
      getThreadAdapterName: () => 'claude',
      unpinMessages: async (threadKey, messageIds) => {
        unpinCalls.push({ threadKey, messageIds: [...messageIds] });
        return messageIds.filter((messageId) => stillPinnedMessageIds.includes(messageId));
      },
      deleteMessage: async (threadKey, messageId) => {
        deleteCalls.push({ threadKey, messageId });
      },
      sendFilesToThread,
      sendMessagesToThread,
      closeQuestion: async () => 'unused',
      compactConversation: () => ({ ok: true, message: 'unused' }),
      answerRequest: async (args) => { answerWaits.push(args.clientTimeoutMs); return { ok: false, error: 'unused' }; },
      whenSessionsRestored: async () => {},
      getSecret: async () => secret,
      // `claude_profiles`: a canned report that records what it was asked for — the pick follows the query the way the
      // real one does (a warm session stays, one stopped by a limit moves, the model `exhausted` has nothing usable).
      listClaudeProfiles: async (query) => {
        claudeProfilesCalls.push(query);
        const { model, currentProfile, isStoppedByLimit } = query;
        const isNothingUsable = model === 'exhausted' || model === 'nowhere';
        const isWarmAccountGone = model === 'gone';
        // The /limits list leaves «work» out for this model: the report says why, and the verdict line repeats it.
        const isWorkUnlisted = model === 'unlisted';
        // The model `cold`: the worker ran on `work` but its cache is cold and `default` is now the pick — the report says to hand it over.
        const isColdHandOver = model === 'cold' && currentProfile !== null;
        const pickReason = isNothingUsable ? 'none'
          : currentProfile === null ? 'soonestWeeklyReset'
            : isStoppedByLimit ? 'movedFromLimited'
              : isWarmAccountGone ? 'movedFromUnavailable'
                : 'warm';
        const recommended = isNothingUsable ? null : pickReason === 'warm' ? currentProfile : model === 'fable' ? 'work' : 'default';
        return {
          model,
          relevantBuckets: ['session', model === 'fable' ? 'weekly_scoped' : 'weekly_all'],
          recommended,
          pickReason,
          nextAvailable: model === 'exhausted' ? { profile: 'work', at: '2026-10-20T10:00:00.000Z' } : null,
          launchOrder: recommended === null ? [] : [recommended],
          openCodeAccounts: [{
            id: 'second', label: 'Second ChatGPT', isDefault: false, provider: 'openai', authKind: 'subscription', loggedIn: true,
            env: { XDG_DATA_HOME: '/data/opencode-profiles/second' }, unsetEnv: ['OPENAI_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], usage: null,
          }],
          ...(isColdHandOver ? { resume: { verdict: 'handOver' as const, profile: 'default', reason: 'cold' as const, pickReason: 'soonestWeeklyReset' as const } } : {}),
          // A query by role: the operator set the builder to Sonnet, the reviewer to an OpenCode model, the planner's OpenCode model is gone.
          ...(query.role === null ? {} : { worker: buildWorkerRoleReport({
            builder: { cli: 'claude', model: 'sonnet', effort: 'high' },
            reviewer: { cli: 'opencode', model: 'openai/gpt-6-astra', effort: 'medium' },
            planner: { cli: 'opencode', model: 'gone/model', effort: null },
          }, query.role, query.role === 'planner' ? 'openCodeModelMissing' : null) }),
          profiles: [
            { name: 'default', label: 'Main', configDir: null, email: 'me@example.com', kind: 'personal', subscriptionType: 'max', loggedIn: true, buckets: [], usageFetchedAt: null, isUsageStale: false, limitedUntil: null, authRefusal: null, billing: null, creditExhaustedAt: null, spentUsd: null, remainingEstimateUsd: null, expiresOn: null, probablyUsedUp: false, renewedAt: null, isEligible: true, chainExclusion: null, headroomPercent: 19, isRecommended: recommended === 'default' },
            { name: 'work', label: 'Work', configDir: '/data/profiles/work', email: 'w@example.com', kind: 'personal', subscriptionType: 'pro', loggedIn: true, buckets: [], usageFetchedAt: null, isUsageStale: false, limitedUntil: null, authRefusal: null, billing: null, creditExhaustedAt: null, spentUsd: null, remainingEstimateUsd: null, expiresOn: null, probablyUsedUp: false, renewedAt: null, isEligible: !isWorkUnlisted, chainExclusion: isWorkUnlisted ? 'notListed' as const : null, headroomPercent: 90, isRecommended: recommended === 'work' },
          ],
        };
      },
      claudeProfilesAnswers,
      port: 0,
    };
    const handle = createSchedulerMcpServer(deps);
    await handle.start();
    return {
      handle,
      store,
      armed,
      claudeProfilesCalls,
      claudeProfilesAnswers,
      unpinCalls,
      stillPinnedMessageIds,
      deleteCalls,
      disarmed,
      boundThreads,
      fileWorkDir,
      fileSendGatewayCalls,
      recordedMessageIds,
      fileSendCalls,
      fileSendHandler,
      messageSendCalls,
      answerWaits,
      messageSendHandler,
    };
  }

  beforeEach(async () => {
    fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'tgcode-mcp-'));
    originalHome = process.env.HOME;
    process.env.HOME = fakeHome;
    fixture = await startFixture();
  });

  afterEach(async () => {
    await fixture.handle.stop();
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    await removeStoreFolder(fakeHome, [fixture.store]);
  });

  it('binds an ephemeral port', () => {
    assert.ok(fixture.handle.port > 0);
  });

  it('refuses GET with 405 instead of opening a standalone SSE stream', async () => {
    // THE restart regression. Answering a GET the SDK's way parks an SSE stream
    // that carries nothing (this server never initiates a message) and dies with
    // the bot's next hot reload; a client that exhausts its reconnect budget
    // latches the whole server `failed`, so an agent session that deliberately
    // survived the restart loses the bot's tools. 405 is the spec's answer for a
    // server with no server-initiated stream, and the SDK client expects it.
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const response = await getMcpEndpoint(fixture.handle.port, token);
    assert.equal(response.statusCode, 405);
    assert.ok(
      !response.contentType.includes('text/event-stream'),
      `no stream was opened (content-type: ${response.contentType})`,
    );
  });

  it('answers an unauthenticated GET with 401, not 405', async () => {
    // The refusal above sits BEHIND the token check, so an unauthenticated
    // prober still learns exactly what it learned before: nothing but 401.
    const response = await getMcpEndpoint(fixture.handle.port, null);
    assert.equal(response.statusCode, 401);
  });

  it('still serves tool calls over POST after refusing GET', async () => {
    // The refusal must scope to GET only — a client that gets 405 on the stream
    // goes on to POST every request, which is the whole transport that matters.
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    await getMcpEndpoint(fixture.handle.port, token);
    const client = await buildClient(fixture.handle.port, token);
    try {
      const tools = await client.listTools();
      assert.ok(
        tools.tools.some((tool) => tool.name === 'schedule_list'),
        'the scheduler tools are reachable over POST',
      );
    } finally {
      await client.close();
    }
  });

  it('destroys active sockets while an initialized client remains connected', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const activeRequest = createIncompleteHttpRequest(fixture.handle.port, token);
    let stopPromise: Promise<void> | null = null;
    try {
      await activeRequest.connected;
      stopPromise = fixture.handle.stop();
      assert.equal(
        await checkPromiseResolvesWithin(stopPromise, schedulerMcpStopTimeoutMs),
        true,
        'stop must destroy the active request socket instead of waiting for its unfinished body',
      );
    } finally {
      if (stopPromise === null) stopPromise = fixture.handle.stop();
      activeRequest.request.destroy();
      await client.close();
      await stopPromise;
    }
  });

  /**
   * A client whose `send_messages_to_user` call is running in a handler the test controls, and the moment that call's response
   * headers reached it (if the server sends them before the result — an SSE response did, within milliseconds of the call).
   */
  async function startHeldMessageCall(): Promise<{ client: Client; call: Promise<CallToolResult>; release: () => void }> {
    let markCallStarted: () => void = () => {};
    const callStarted = new Promise<void>((resolve) => { markCallStarted = resolve; });
    let release: () => void = () => {};
    const released = new Promise<void>((resolve) => { release = resolve; });
    fixture.messageSendHandler.current = async () => {
      markCallStarted();
      await released;
      return { ok: true, summary: 'Delivered 1 message', sentMessageIds: [1], sentItems: [], undeliveredCount: 0 };
    };
    let markCallHeadersReceived: () => void = () => {};
    const callHeadersReceived = new Promise<void>((resolve) => { markCallHeadersReceived = resolve; });
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = new Client({ name: 'test-agent', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${fixture.handle.port}/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
      fetch: async (url, init) => {
        const response = await fetch(url, init);
        if (typeof init?.body === 'string' && init.body.includes('"tools/call"')) markCallHeadersReceived();
        return response;
      },
    }));
    const call = client.callTool({ name: 'send_messages_to_user', arguments: { messages: ['hello'] } }).then((result) => CallToolResultSchema.parse(result));
    await callStarted;
    // The cut has to meet the state a restart meets: the call running, and its response's headers at the client if the server
    // sends them early. A JSON response sends none, so the wait is bounded.
    await checkPromiseResolvesWithin(callHeadersReceived, callHeadersWaitMs);
    return { client, call, release };
  }

  // The process-level twin: `workerRolesE2e.test.ts` › «the provider disconnects…», whose restart lands inside the agent's
  // `answer_request` (the step before ended once the answer was in the topic, while the bot was still pinning it).
  it('a tool call still running when the drain of a stop ends is cut, and fails at once on the client instead of waiting out its request timeout', async () => {
    // Answered as an SSE stream, the headers went out a moment after the call came in, and a cut stream was then reported only to
    // the client's `onerror`, never to the call: it waited out its request timeout (measured: 60 s in the SDK client and in
    // OpenCode, about 2 min in Claude Code 2.1.331), and the agent's turn with it.
    const { client, call, release } = await startHeldMessageCall();
    try {
      await fixture.handle.stop({ drainMs: cutCallDrainMs });
      const isFailed = await checkPromiseResolvesWithin(
        call.then(() => { throw new Error('the cut call was answered'); }, () => undefined),
        inFlightCallFailureTimeoutMs,
      );
      assert.equal(isFailed, true, 'the cut call fails at once, so the agent goes on');
    } finally {
      release();
      await client.close();
    }
  });

  it('a stop lets a tool call already running finish within its drain: the agent gets the result, not an error', async () => {
    // A restart that lands while an answer is being posted and pinned: cut, the agent was told the call failed although the
    // requester already saw the answer — and would send it again.
    const { client, call, release } = await startHeldMessageCall();
    try {
      const stopped = fixture.handle.stop({ drainMs: heldCallDrainMs });
      release();
      const result = await call;
      assert.equal(result.isError, undefined, firstText(result));
      assert.match(firstText(result), /Delivered 1 message/);
      assert.equal(await checkPromiseResolvesWithin(stopped, inFlightCallFailureTimeoutMs), true, 'the stop ends once the call has');
    } finally {
      await client.close();
    }
  });

  /**
   * @name HeldMessageSends
   * @description `send_messages_to_user` runs that the test holds: the first `heldCount` wait for `release(index)`, later ones answer
   * at once. `runCount` counts every run of the handler — a call refused before any tool runs adds none.
   */
  interface HeldMessageSends {
    getRunCount: () => number;
    waitForRuns: (count: number) => Promise<void>;
    release: (index: number) => void;
    releaseAll: () => void;
  }

  function holdMessageSends(heldCount: number): HeldMessageSends {
    let runCount = 0;
    const releases: Array<() => void> = [];
    const runWaiters: Array<{ count: number; resolve: () => void }> = [];
    fixture.messageSendHandler.current = async () => {
      runCount += 1;
      for (const waiter of runWaiters.filter((candidate) => runCount >= candidate.count)) waiter.resolve();
      if (runCount <= heldCount) await new Promise<void>((resolve) => { releases.push(resolve); });
      return { ok: true, summary: 'Delivered 1 message', sentMessageIds: [1], sentItems: [], undeliveredCount: 0 };
    };
    return {
      getRunCount: () => runCount,
      waitForRuns: (count) => (runCount >= count ? Promise.resolve() : new Promise((resolve) => { runWaiters.push({ count, resolve }); })),
      release: (index) => releases[index]?.(),
      releaseAll: () => { for (const release of releases) release(); },
    };
  }

  /** Resolve once the server has ACCEPTED the connection `client` opened (Node's `net.server.socket` channel). */
  function waitForServerAccept(client: Socket): Promise<void> {
    return new Promise((resolve) => {
      const channel = diagnosticsChannel.channel('net.server.socket');
      const accepted: Socket[] = [];
      const check = (): void => {
        if (client.localPort === undefined || !accepted.some((socket) => socket.remotePort === client.localPort)) return;
        channel.unsubscribe(onAccept);
        resolve();
      };
      const onAccept = (message: unknown): void => {
        if (typeof message !== 'object' || message === null || !('socket' in message) || !(message.socket instanceof Socket)) return;
        accepted.push(message.socket);
        check();
      };
      channel.subscribe(onAccept);
      client.once('connect', check);
    });
  }

  it('a call that comes in over a kept-alive connection while a stop drains is refused before any tool runs, and fails at once', async () => {
    // Two agents have calls running when the bot stops; one keeps the drain open. The other's call ends and its connection stays
    // alive (Node's server still serves a kept-alive connection after `close()`), so its next call comes in over it. Taken, that
    // call would run — post an answer — and be cut when the drain ends: its agent told it failed for an answer its requester sees.
    // Here the connection is closed as soon as the call ends (the close-on-end guard acts first — pinned alone by «…a connection
    // closes as soon as its running call ends»); the refusal alone is pinned by «…opened just before the stop…».
    const sends = holdMessageSends(heldCallCount);
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    // One kept-alive socket: the late call is queued on it and goes out over the SAME connection the moment the ending call ends.
    const keptAliveAgent = new Agent({ keepAlive: true, maxSockets: 1 });
    let stopped: Promise<void> | null = null;
    try {
      const drainHoldingCall = startRawMessageSendCall(fixture.handle.port, token, 1, { agent: new Agent() });
      await sends.waitForRuns(1);
      const endingCall = startRawMessageSendCall(fixture.handle.port, token, 2, { agent: keptAliveAgent });
      await sends.waitForRuns(heldCallCount);
      stopped = fixture.handle.stop({ drainMs: heldCallDrainMs });
      const lateCall = startRawMessageSendCall(fixture.handle.port, token, 3, { agent: keptAliveAgent });
      sends.release(1);
      assert.equal((await endingCall).statusCode, 200, 'the call running at the stop finished within the drain');

      const isRefused = await checkPromiseResolvesWithin(
        lateCall.then(
          (response) => { if (response.statusCode === 200) throw new Error(`the call that came in while stopping was answered: ${response.body}`); },
          () => undefined,
        ),
        lateCallRefusalTimeoutMs,
      );
      assert.equal(isRefused, true, 'the late call fails at once, while the drain is still open');
      assert.equal(sends.getRunCount(), heldCallCount, 'no tool ran for the late call');
      sends.release(0);
      assert.equal((await drainHoldingCall).statusCode, 200);
    } finally {
      sends.releaseAll();
      await stopped;
      keptAliveAgent.destroy();
    }
  });

  it('a call sent over a connection opened just before the stop is refused with a 503 before any tool runs — no close reaches that connection', async () => {
    // A client opened its connection a moment before the bot stopped and sends its request just after. Node counts a connection
    // that has not completed its first request as busy, so neither the stop's idle close nor the close-on-end reaches it: only the
    // refusal keeps the call from running (and being cut when the drain ends, after it may have posted an answer).
    const sends = holdMessageSends(1);
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    let stopped: Promise<void> | null = null;
    const drainHoldingCall = startRawMessageSendCall(fixture.handle.port, token, 1, { agent: new Agent() });
    await sends.waitForRuns(1);
    const freshConnection = connect(fixture.handle.port, '127.0.0.1');
    freshConnection.on('error', () => {});
    // Listened for from the moment the connection is opened: the accept may come before the test's next step.
    const freshConnectionAccepted = waitForServerAccept(freshConnection);
    try {
      await freshConnectionAccepted;
      stopped = fixture.handle.stop({ drainMs: heldCallDrainMs });
      const lateCall = startRawMessageSendCall(fixture.handle.port, token, 2, { socket: freshConnection });

      const isAnswered = await checkPromiseResolvesWithin(lateCall.then(() => undefined), lateCallRefusalTimeoutMs);
      assert.equal(isAnswered, true, 'the late call is answered at once, while the drain is still open');
      const { statusCode, connectionHeader, body } = await lateCall;
      assert.equal(statusCode, 503, body);
      assert.equal(connectionHeader, 'close');
      const parsedBody: { error?: { code?: number; message?: string } } = JSON.parse(body);
      assert.equal(parsedBody.error?.code, -32000);
      assert.match(parsedBody.error?.message ?? '', /this call was NOT run/);
      assert.equal(sends.getRunCount(), 1, 'no tool ran for the late call');
      sends.release(0);
      assert.equal((await drainHoldingCall).statusCode, 200);
    } finally {
      sends.releaseAll();
      await stopped;
      freshConnection.destroy();
    }
  });

  it('while a stop drains, a connection closes as soon as its running call ends', async () => {
    // Kept alive, it could carry the agent's next call while the stop goes on; closed, the next call opens a connection the
    // stopped server refuses at once.
    const sends = holdMessageSends(heldCallCount);
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const keptAliveAgent = new Agent({ keepAlive: true });
    let reportEndingCallSocket: (socket: Socket) => void = () => {};
    const endingCallSocket = new Promise<Socket>((resolve) => { reportEndingCallSocket = resolve; });
    let stopped: Promise<void> | null = null;
    try {
      const drainHoldingCall = startRawMessageSendCall(fixture.handle.port, token, 1, { agent: new Agent() });
      await sends.waitForRuns(1);
      const endingCall = startRawMessageSendCall(fixture.handle.port, token, 2, {
        agent: keptAliveAgent,
        onSocket: reportEndingCallSocket,
      });
      await sends.waitForRuns(heldCallCount);
      stopped = fixture.handle.stop({ drainMs: heldCallDrainMs });
      const socket = await endingCallSocket;
      const socketClosed = new Promise<void>((resolve) => { socket.once('close', () => resolve()); });
      sends.release(1);
      assert.equal((await endingCall).statusCode, 200, 'the call running at the stop finished within the drain');
      assert.equal(
        await checkPromiseResolvesWithin(socketClosed, lateCallRefusalTimeoutMs),
        true,
        'its connection closed at once, while the drain is still open',
      );
      sends.release(0);
      assert.equal((await drainHoldingCall).statusCode, 200);
    } finally {
      sends.releaseAll();
      await stopped;
      keptAliveAgent.destroy();
    }
  });

  it('rejects a connection with no token', async () => {
    await assert.rejects(buildClient(fixture.handle.port, null));
  });

  it('rejects a connection with an invalid token', async () => {
    await assert.rejects(buildClient(fixture.handle.port, 'garbage.token'));
  });

  it('tells the agent, in the instructions and both send tools, that a big image goes as a file', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const sidePhrase = `${telegramPhotoMaxSidePx} px`;
      assert.match(client.getInstructions() ?? '', new RegExp(`images over ${sidePhrase} go as a file`));
      const tools = (await client.listTools()).tools;
      for (const toolName of ['send_file_to_user', 'send_messages_to_user']) {
        const tool = tools.find((candidate) => candidate.name === toolName);
        const description = tool?.description ?? '';
        assert.ok(description.includes(sidePhrase), `${toolName} states the ${sidePhrase} rule: ${description}`);
        // The `as_file` argument (the per-item one for send_messages_to_user) says when to set it by hand.
        assert.ok(
          JSON.stringify(tool?.inputSchema).includes('whose text must stay crisp'),
          `${toolName}'s as_file argument carries the crisp-text hint`,
        );
      }
    } finally {
      await client.close();
    }
  });

  it('send_messages_to_user carries the whole mid-turn rule and the delivered-reply rule in full (the instructions carry them in short): answer through it, repeat it in a native question of the same step, never a [Request] message; what it delivered is the reply, never repeated, more through it again, else exactly «Answered via MCP.»', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === 'send_messages_to_user');
      assert.match(tool?.title ?? '', /or the answer to a mid-turn message/);
      const description = tool?.description ?? '';
      assert.match(description, /the answer to a user message that arrived while you were working \(mid-turn\) and carries no \[Request\] header \(one with it is answered through answer_request\) goes through this tool \(a message that needs no reply too: acknowledge it briefly\)/);
      assert.match(description, /if the same step asks a native question, repeat the answer briefly in the question's text/);
      assert.match(description, /or to answer a mid-turn user message \(see the Note\)\./, 'the opening sentence names the one-message use too');
      assert.doesNotMatch(description, /only reach for it when multiple discrete messages are wanted/, 'the old «only for several messages» note no longer contradicts the rule');
      // TGC-69: what the tool delivered IS the reply — the old «does NOT replace your normal reply at the end of a turn» made nearly every
      // answer reach the owner twice. All three parts: never repeat; more to say → the tool again; nothing more → exactly the phrase.
      assert.ok(description.includes(sentReplyRuleText), 'the whole rule, word for word');
      assert.match(description, /A message delivered through send_messages_to_user IS your reply to the user\. Never repeat, summarise or translate it in plain text\./);
      assert.match(description, /If you have something more to tell the user, call send_messages_to_user again\./);
      // True on every backend (review, round 3): the mark is the agent's; only on Claude Code does the bot end the turn at the call.
      assert.match(description, /When it is your last message and you will do nothing more in this turn, set end_turn: true \(never on an answer sent in the middle of work\): on Claude Code the bot then ends your turn right at this call, once every item is delivered\./);
      assert.match(description, /If your turn goes on after your last send anyway \(no mark, or another CLI\) and you have nothing more to say, your whole final text is exactly: `Answered via MCP\.`/);
      assert.doesNotMatch(description, /— your turn ends right at this call/, 'no flat promise that holds on Claude Code only');
      assert.match(description, /A turn that delivered nothing through it answers in plain text as usual; a failed delivery is not an answer\./);
      assert.doesNotMatch(description, /does NOT replace your normal reply/, 'the contradicting note is gone');
      const messagesArgument = JSON.stringify(tool?.inputSchema ?? {});
      assert.match(messagesArgument, /What it delivers IS your reply: never print it again as plain text/, 'the argument description agrees');
      assert.doesNotMatch(messagesArgument, /your normal reply/, 'no argument text promises a reply after it');
    } finally {
      await client.close();
    }
  });

  it('reports connect-time server instructions on initialize', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const instructions = client.getInstructions();
      assert.ok(instructions, 'server should report instructions on initialize');
      // Use-case pointer, not recipe repetition: names the tools + the fresh-session caveat.
      assert.match(instructions, /schedule_create/);
      assert.match(instructions, /send_file_to_user/);
      assert.match(instructions, /send_messages_to_user/);
      assert.match(instructions, /fresh session/);
      // A mid-turn answer in plain text can vanish into a hidden reasoning block, so it goes through the send tool; a question with
      // buttons asked in the same step repeats it (the owner's whole rule, in the always-read text). A message with a [Request] header
      // is answered through answer_request, never here.
      assert.match(instructions, /answer a mid-turn message with no \[Request\] header \(plain text may get lost\) → send_messages_to_user/);
      assert.match(instructions, /a question with buttons in that step repeats the answer briefly\./);
      // TGC-69: the delivered message IS the reply, in short with all three parts, in the always-read text too.
      assert.ok(instructions.includes(sentReplyRuleShortText), 'the short rule, word for word');
      assert.match(instructions, /What it delivers IS your reply: never repeat, summarise or translate it in text; more to say → call it again\. Last message, no more work → end_turn: true \(Claude Code ends the turn there; never mid-work\); else nothing more to say → your whole final text is exactly `Answered via MCP\.`\n/);
      assert.match(instructions, /Review \/ remove jobs → schedule_list \/ schedule_cancel/);
      // Watchdogs go through a check, never a hand-made watcher.
      assert.match(instructions, /checkCommand/);
      assert.match(instructions, /NEVER build your own watcher/);
      // An orchestrating agent loads the bot's manager skill and watches each worker the schedule_create way. The
      // always-loaded bullet stays short: the recipe itself lives in the tool description, never twice in the context.
      const orchestrationBullet = instructions.split('\n').find((line) => line.includes('`charness-orchestration`')) ?? '';
      assert.ok(orchestrationBullet, 'names the bot\'s orchestration add-on');
      assert.ok(orchestrationBullet.length <= maxOrchestrationBulletLength, `${orchestrationBullet.length} characters`);
      assert.match(orchestrationBullet, /checkCommand, cron, status arguments/, 'the recipe\'s arguments are named');
      assert.doesNotMatch(orchestrationBullet, /isPinSilent/);
      assert.match(orchestrationBullet, /never `kill -0` alone/);
      assert.ok(!instructions.includes(workerWatchCheckCommand), 'the recipe is in the tool description only');
    } finally {
      await client.close();
    }
  });

  it('exposes the file-send tool under its agent-facing name send_file_to_user', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(toolNames.includes('send_file_to_user'), 'file-send tool should be listed as send_file_to_user');
    assert.ok(!toolNames.includes('send_file'), 'the old send_file name must not be exposed anymore');
  });

  it('exposes the discrete-message tool as send_messages_to_user', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const toolNames = (await client.listTools()).tools.map((tool) => tool.name);
      assert.ok(toolNames.includes('send_messages_to_user'), 'message-send tool should be listed');
    } finally {
      await client.close();
    }
  });

  it('claude_profiles: listed for a thread AND a directory scope, passes the query through, answers the verdict line and one short line per account; the JSON only with verbose', async () => {
    const callProfiles = async (client: Awaited<ReturnType<typeof buildClient>>, args: Record<string, string | boolean>): Promise<string> =>
      ((await client.callTool({ name: 'claude_profiles', arguments: args })).content as Array<{ type: string; text: string }>)[0].text;
    // The JSON of a `verbose` answer (everything after its verdict line).
    const readVerboseReport = (answer: string): Record<string, unknown> => JSON.parse(answer.split('\n').slice(1).join('\n')) as Record<string, unknown>;
    for (const scope of [{ kind: 'thread' as const, threadKey: threadAKey }, { kind: 'dir' as const, directory: fixture.fileWorkDir }]) {
      const client = await buildClient(fixture.handle.port, buildSchedulerMcpToken(secret, scope));
      try {
        const tool = (await client.listTools()).tools.find((candidate) => candidate.name === 'claude_profiles');
        assert.ok(tool, `claude_profiles is offered to a ${scope.kind} scope`);
        assert.match(tool.description ?? '', /CLAUDE_CONFIG_DIR/);
        assert.match(tool.description ?? '', /OpenCode: one line per signed-in account of every provider[^]*?XDG_DATA_HOME[^]*?--session[^]*?OPENCODE_DB/);
        assert.match(tool.description ?? '', /`<id>\/<provider>` \(`default` = OpenCode's own login of that provider\) — choose by provider, then `--model <provider>\/<model>`/);
        assert.match(tool.description ?? '', /`verbose: true`: the whole report as JSON\./);
        assert.doesNotMatch(tool.description ?? '', /spentUsd|launchOrder|unsetEnv|isEligible/, 'no field of the JSON is explained any more');
        const description = tool.description ?? '';
        // The opening is what an agent reads: the list rule comes first, then the order it implies (API credit, then the soonest weekly reset).
        assert.match(
          description,
          /^Which Claude account a child `claude` you launch or resume runs on[^]*?`recommended` follows the operator's \/limits auto-switch list: once it names a Claude account, only accounts with an enabled rung there are offered[^]*?A NEW agent \(omit `currentProfile`\) goes to an `api`-billed account of the list first while its credit lasts[^]*?, then to the usable subscription whose weekly limit resets SOONEST/,
          'the list rule, then API first, then the soonest weekly reset — in that order',
        );
        assert.ok(description.indexOf('/limits auto-switch list') < description.indexOf('A NEW agent'), 'the list is introduced before any "list" wording and before the new-agent rule');
        assert.doesNotMatch(description, /NEVER picked|unless the operator asked|goes to the usable account whose weekly/, 'the old «never an API account unless asked» opening is gone');
        assert.deepEqual(Object.keys(tool.inputSchema.properties ?? {}).sort(), ['currentProfile', 'full', 'isStoppedByLimit', 'lastRunEndedAt', 'model', 'resumeSessionId', 'role', 'threadKey', 'verbose']);
        // The resume rules an agent reads: the clock restart of the accounts reminders, the two inputs, the two verdicts, the exception.
        assert.match(description, /Calling it IS looking at the limits: the bot's `\[Accounts …\]` reminders then wait another interval\./);
        assert.match(description, /pass `currentProfile` \(the profile it last ran on\), `lastRunEndedAt` \(when its last run ended — the last write of its log; omitted = cold\) and `resumeSessionId` \(its session id: a Claude UUID or an OpenCode `ses_…`\)/);
        assert.match(description, /`hand over: …` → do NOT resume it: call this tool again for the NEW worker as for any new worker \(by `role` or `model`\) and take THAT answer's account; nothing was reserved/);
        assert.match(description, /Call it ONCE before launching or resuming each worker \(a `claude` or an `opencode run`\)[^]*?its pick is held for 3 min/);
        assert.match(description, /— except `workersBusy` \(this conversation runs as many workers as it may: launch nothing, of either CLI; wait with a watch on one of your running workers; none running → a one-off retry about 5 minutes ahead\), `accountsBusy` \(`nextAvailable` is null: launch nothing; `schedule_create` a one-off retry about 5 minutes ahead[^]*?no question to the user\) and an OpenCode ask \(no Claude account\)/);
        assert.match(description, /`workerEnvironment`/);
        assert.match(description, /pass `threadKey`/);
        assert.match(description, /a reviewer already running there may apply its own findings, then a fresh reviewer checks/);
        assert.match(description, /last run ended 55 min ago or more \(the prompt cache is cold\) and another account is now the pick; otherwise it resumes where it ran/);
        assert.match(description, /A worker cut off MID-RUN by a usage limit[^]*?is the exception: pass `isStoppedByLimit: true` and resume the SAME session at once/);
        assert.equal((tool.inputSchema.properties?.lastRunEndedAt as { maxLength?: number } | undefined)?.maxLength, 40);
        assert.equal((tool.inputSchema.properties?.currentProfile as { maxLength?: number } | undefined)?.maxLength, claudeProfileNameMaxLength, 'a profile name is never longer than the registry allows');
        assert.equal(await callProfiles(client, { model: 'fable' }), [
          'recommended: work → CLAUDE_CONFIG_DIR=/data/profiles/work (soonest weekly reset)',
          'Claude accounts (✓ next process, • usable, ✗ not; record the id, tell the user the «name»):',
          '• default «Main»: max · usage not read yet',
          '✓ work «Work»: pro · usage not read yet',
          'OpenCode accounts (choose by provider, --model <provider>/<model>; launch AND resume with the line\'s XDG_DATA_HOME, OPENAI_API_KEY OPENCODE_AUTH_CONTENT OPENCODE_DB and the line\'s own unset variables removed):',
          '• second/openai «Second ChatGPT»: ChatGPT subscription · XDG_DATA_HOME=/data/opencode-profiles/second',
        ].join('\n'), 'the short answer: no email, no JSON');
        const report = readVerboseReport(await callProfiles(client, { model: 'fable', verbose: true })) as { model: string | null; recommended: string | null; pickReason: string; nextAvailable: unknown; profiles: Array<{ name: string }> };
        assert.equal(report.model, 'fable');
        assert.equal(report.pickReason, 'soonestWeeklyReset');
        assert.deepEqual(report.profiles.map((profile) => profile.name), ['default', 'work']);
        assert.deepEqual((report as { openCodeAccounts?: unknown }).openCodeAccounts, [{
          id: 'second', label: 'Second ChatGPT', isDefault: false, provider: 'openai', authKind: 'subscription', loggedIn: true,
          env: { XDG_DATA_HOME: '/data/opencode-profiles/second' }, unsetEnv: ['OPENAI_API_KEY', 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], usage: null,
        }]);
        assert.match(await callProfiles(client, {}), /^recommended: default → default profile, set no CLAUDE_CONFIG_DIR \(soonest weekly reset\)\n/);
        assert.match(
          await callProfiles(client, { currentProfile: 'work' }),
          /^recommended: work → CLAUDE_CONFIG_DIR=\/data\/profiles\/work \(stays on the warm account\)\n/,
          'a warm session stays on its account',
        );
        assert.match(
          await callProfiles(client, { currentProfile: ' work ', isStoppedByLimit: true }),
          /^recommended: default → default profile, set no CLAUDE_CONFIG_DIR \(moved: work stopped on a limit\)\n/,
          'a session stopped by a limit moves, and the name is trimmed',
        );
        // A hand-over leads the answer; the verbose JSON carries the whole report with `resume`.
        const coldAnswer = await callProfiles(client, { model: 'cold', currentProfile: 'work', lastRunEndedAt: '2026-11-21T10:00:00Z', verbose: true });
        assert.equal(
          coldAnswer.split('\n')[0],
          'hand over: work is cold (its last run ended 55 min ago or more, or at an unknown time) and default is the pick now (soonest weekly reset) → do not resume it; call claude_profiles again for the NEW worker (by `role` or `model`, no `currentProfile` / `resumeSessionId`) and launch from that answer; a reviewer already on the account that answer names may apply its own findings, then a fresh reviewer checks.',
        );
        assert.deepEqual(readVerboseReport(coldAnswer).resume, { verdict: 'handOver', profile: 'default', reason: 'cold', pickReason: 'soonestWeeklyReset' });
        for (const [args, expected] of [
          [{ lastRunEndedAt: '2026-11-21T10:00:00Z' }, /lastRunEndedAt needs currentProfile/],
          [{ currentProfile: 'work', lastRunEndedAt: 'a while ago' }, /lastRunEndedAt must be an ISO 8601 instant/],
        ] as const) {
          const refusal = await client.callTool({ name: 'claude_profiles', arguments: args });
          assert.equal(refusal.isError, true, JSON.stringify(args));
          assert.match((refusal.content as Array<{ type: string; text: string }>)[0].text, expected);
        }
        const none = await callProfiles(client, { model: 'exhausted', verbose: true });
        assert.equal(none.split('\n')[0], 'none usable — next: work at 2026-10-20T10:00:00.000Z');
        assert.equal(
          (await callProfiles(client, { model: 'gone', currentProfile: 'work' })).split('\n')[0],
          'recommended: default → default profile, set no CLAUDE_CONFIG_DIR (moved: work can no longer run)',
          'a warm session whose account can no longer run is reported as moved, not as a new agent',
        );
        assert.equal((await callProfiles(client, { model: 'nowhere' })).split('\n')[0], 'none usable — no account names a time it frees up');
        const unlisted = await callProfiles(client, { model: 'unlisted' });
        assert.equal(
          unlisted.split('\n')[0],
          'recommended: default → default profile, set no CLAUDE_CONFIG_DIR (soonest weekly reset) [not offered — not in the /limits list: work]',
          'an account the list leaves out is named with its reason on the first line',
        );
        assert.ok(unlisted.split('\n').includes('✗ work «Work»: not in the /limits list · pro · usage not read yet'), 'its line says why');
        for (const args of [{ isStoppedByLimit: true }, { isStoppedByLimit: true, currentProfile: '   ' }]) {
          const refusal = await client.callTool({ name: 'claude_profiles', arguments: args });
          assert.equal(refusal.isError, true, `${JSON.stringify(args)} is refused: a stop on a limit needs the account that was stopped`);
          assert.match((refusal.content as Array<{ type: string; text: string }>)[0].text, /isStoppedByLimit needs currentProfile/);
        }
        const tooLong = await client.callTool({ name: 'claude_profiles', arguments: { currentProfile: 'x'.repeat(claudeProfileNameMaxLength + 1) } }).catch(() => ({ isError: true }));
        assert.equal(tooLong.isError, true, 'a name over the registry\'s length is refused at the boundary');
        const noneReport = readVerboseReport(none);
        assert.equal(noneReport.recommended, null);
        assert.deepEqual(noneReport.nextAvailable, { profile: 'work', at: '2026-10-20T10:00:00.000Z' }, 'nextAvailable rides in the verbose JSON');
      } finally {
        await client.close();
      }
    }
    // The thread scope names its asker; the folder scope with no bound topic names none (no mark, no cap).
    // Its folder is known all the same: the settings of a project there apply to the worker too.
    const callsOfOneScope = (askerThreadKey: string | null, askerDirectory: string | null): ClaudeProfilesQuery[] => [
      { role: null, model: 'fable', currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: 'fable', currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: null, currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: null, currentProfile: 'work', isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: null, currentProfile: 'work', isStoppedByLimit: true, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: 'cold', currentProfile: 'work', isStoppedByLimit: false, lastRunEndedAtMs: Date.parse('2026-11-21T10:00:00Z'), resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: 'exhausted', currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: 'gone', currentProfile: 'work', isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: 'nowhere', currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
      { role: null, model: 'unlisted', currentProfile: null, isStoppedByLimit: false, lastRunEndedAtMs: null, resumeSessionId: null, askerThreadKey, askerDirectory },
    ];
    assert.deepEqual(fixture.claudeProfilesCalls, [...callsOfOneScope(threadAKey, null), ...callsOfOneScope(null, fixture.fileWorkDir)], 'the refused calls never reached the port');
  });

  it('claude_profiles asked again with nothing changed answers the fresh verdict and «as in your call N min ago»; verbose, another conversation, a forgotten context or a changed picture get the full answer', async () => {
    const callProfiles = async (client: Awaited<ReturnType<typeof buildClient>>, args: Record<string, string | boolean>): Promise<string> =>
      ((await client.callTool({ name: 'claude_profiles', arguments: args })).content as Array<{ type: string; text: string }>)[0].text;
    const client = await buildClient(fixture.handle.port, buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey }));
    const other = await buildClient(fixture.handle.port, buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadBKey }));
    const repeatLine = /^Accounts as in your call \d+ min ago \(nothing that moves a pick changed since\); full: true lists them again, verbose: true every field\.$/;
    try {
      const full = await callProfiles(client, {});
      assert.match(full, /\nClaude accounts \(/);
      const repeat = (await callProfiles(client, {})).split('\n');
      assert.equal(repeat[0], 'recommended: default → default profile, set no CLAUDE_CONFIG_DIR (soonest weekly reset)', 'the verdict is always fresh');
      assert.match(repeat[1] ?? '', repeatLine);
      assert.equal(repeat.length, 2);
      // Another query (a warm resume) with the same lists: the fresh verdict for it, and the lists stand.
      const resumed = (await callProfiles(client, { currentProfile: 'default' })).split('\n');
      assert.equal(resumed[0], 'recommended: default → default profile, set no CLAUDE_CONFIG_DIR (stays on the warm account)');
      assert.match(resumed[1] ?? '', repeatLine);
      assert.match(await callProfiles(other, {}), /\nClaude accounts \(/, 'another conversation never saw the list');
      // An agent that does not hold the lists (a sub-agent on the same token, a dropped result) gets the SHORT list back, never the JSON.
      const again = await callProfiles(client, { full: true });
      assert.match(again, /\nClaude accounts \(/, 'full: true answers the account lines');
      assert.doesNotMatch(again, /"profiles"|Accounts as in your call/);
      assert.match(await callProfiles(client, { verbose: true }), /\n\{\n "model": null/, 'verbose is always the whole report');
      assert.match(await callProfiles(client, { model: 'unlisted' }), /\n✗ work «Work»: not in the \/limits list/, 'a changed picture: the full answer');
      fixture.claudeProfilesAnswers.forget(threadAKey);
      assert.match(await callProfiles(client, { model: 'unlisted' }), /\nClaude accounts \(/, 'the agent lost its context: the full answer again');
    } finally {
      await client.close();
      await other.close();
    }
  });

  it('claude_profiles by role: the role\'s launch leads the first line with «the bot\'s default — your own instructions win», then the account (Claude), «no Claude account needed» (OpenCode) or the conversation\'s own model (unavailable); role with model is refused', async () => {
    const client = await buildClient(fixture.handle.port, buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey }));
    const callProfiles = async (args: Record<string, string | boolean>): Promise<string> =>
      ((await client.callTool({ name: 'claude_profiles', arguments: args })).content as Array<{ type: string; text: string }>)[0].text;
    try {
      const tool = (await client.listTools()).tools.find((candidate) => candidate.name === 'claude_profiles');
      const roleProperty = tool?.inputSchema.properties?.role as { enum?: string[]; description?: string } | undefined;
      assert.deepEqual(roleProperty?.enum, ['builder', 'storageBuilder', 'investigator', 'reviewer', 'miniReviewer', 'planner', 'testRunner']);
      // Test runs are the test runner's (the cheapest model), never the builder's.
      assert.match(roleProperty?.description ?? '', /`builder` — code and its tests, debugging, rework, the fixes of what a test run found;/);
      assert.match(roleProperty?.description ?? '', /`testRunner` — runs the suites and e2e runs, waits for a pipeline, an e2e run or a deploy and reports; fixes nothing\./);
      assert.doesNotMatch(roleProperty?.description ?? '', /e2e and live runs/);
      assert.match(roleProperty?.description ?? '', /`storageBuilder` — a builder whose work touches data persistence/, 'the role description is the one home of what each role covers');
      assert.match(roleProperty?.description ?? '', /neither the user nor a general delegate skill you follow names its model \(they do → pass `model` instead\)/);
      assert.match(tool?.description ?? '', /the bot's DEFAULT: a model the user names, or a general delegate skill you follow names for the role, wins/);
      assert.match(tool?.description ?? '', /An OpenCode role needs no Claude account; a role that cannot run here \(`worker\.unavailable`\) → launch the worker on the CLI, model and effort this conversation runs on — on Claude, call this tool again with that model and take its account; on OpenCode, again with `model: "<provider>\/<model>"`; this answer reserved nothing\./);
      const builder = await callProfiles({ role: 'builder' });
      assert.equal(
        builder.split('\n')[0],
        'builder: claude -p --model sonnet --effort high — the bot\'s default for this role; a model the user or your general delegate skill names wins | account: recommended: default → default profile, set no CLAUDE_CONFIG_DIR (soonest weekly reset)',
      );
      const builderReport = await callProfiles({ role: 'builder', verbose: true });
      assert.deepEqual((JSON.parse(builderReport.split('\n').slice(1).join('\n')) as { worker: unknown }).worker, { role: 'builder', cli: 'claude', model: 'sonnet', effort: 'high', isBuiltIn: false, unavailable: null });
      assert.equal(
        (await callProfiles({ role: 'reviewer' })).split('\n')[0],
        'reviewer: opencode run --model openai/gpt-6-astra --variant medium — the bot\'s default for this role; a model the user or your general delegate skill names wins; no Claude account needed',
      );
      assert.match(
        (await callProfiles({ role: 'planner' })).split('\n')[0],
        /^planner: the bot's default is opencode run --model gone\/model, but its OpenCode model is not in the catalog \(provider disconnected or model gone\) → launch it on the CLI, model and effort this conversation runs on — on Claude, call claude_profiles again with that model and take that answer's account; on OpenCode, call it again with `model: "<provider>\/<model>"` and take an account of that answer's `openCodeAccounts` — this answer reserved nothing$/,
      );
      const both = await client.callTool({ name: 'claude_profiles', arguments: { role: 'builder', model: 'opus' } });
      assert.equal(both.isError, true);
      assert.match((both.content as Array<{ type: string; text: string }>)[0].text, /Pass `model` OR `role`, not both: `model` when the user or a general delegate skill you follow names the worker's model, `role` when nothing does\./);
      const unknown = await client.callTool({ name: 'claude_profiles', arguments: { role: 'coder' } }).catch(() => ({ isError: true, content: [] }));
      assert.equal(unknown.isError, true, 'an unknown role is refused at the boundary');
    } finally {
      await client.close();
    }
    assert.deepEqual(fixture.claudeProfilesCalls.map((query) => query.role), ['builder', 'builder', 'reviewer', 'planner'], 'the refused calls never reached the port');
  });

  it('send_messages_to_user routes each message to the scope-resolved thread', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: ['🗞 Digest', '📅 4 September', 'headline one https://t.me/x/1'] },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.equal(fixture.messageSendCalls.length, 1);
      assert.equal(fixture.messageSendCalls[0].threadKey, threadAKey);
      assert.deepEqual(fixture.messageSendCalls[0].options.messages, [
        '🗞 Digest',
        '📅 4 September',
        'headline one https://t.me/x/1',
      ]);
      assert.match(firstText(result), /Delivered 3 messages/);
    } finally {
      await client.close();
    }
  });

  describe('send_messages_to_user `end_turn` (TGC-69): the result confirms the end only when every item landed — the one line the Claude hook ends the turn on', () => {
    async function callSend(args: Record<string, unknown>): Promise<CallToolResult> {
      const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
      const client = await buildClient(fixture.handle.port, token);
      try {
        return CallToolResultSchema.parse(await client.callTool({ name: 'send_messages_to_user', arguments: args }));
      } finally {
        await client.close();
      }
    }

    it('the argument is an optional boolean with its own description', async () => {
      const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
      const client = await buildClient(fixture.handle.port, token);
      try {
        const tool = (await client.listTools()).tools.find((candidate) => candidate.name === 'send_messages_to_user');
        const properties = (tool?.inputSchema.properties ?? {}) as Record<string, { type?: string; description?: string }>;
        assert.equal(properties.end_turn?.type, 'boolean');
        assert.equal(properties.end_turn?.description, sendEndTurnArgumentDescription);
        assert.ok(!(tool?.inputSchema.required ?? []).includes('end_turn'), 'optional');
      } finally {
        await client.close();
      }
    });

    it('delivered in full with end_turn: true → the summary, then the confirmation and what to write if the turn goes on anyway', async () => {
      const result = await callSend({ messages: ['done', 'details'], end_turn: true });
      assert.notEqual(result.isError, true, firstText(result));
      assert.equal(firstText(result), `Delivered 2 messages to the topic.\n${sendEndTurnConfirmation} If it goes on, your whole final text is exactly \`Answered via MCP.\``);
    });

    it('partly delivered with end_turn: true → no confirmation; the result says the turn goes on', async () => {
      fixture.messageSendHandler.current = async () => ({ ok: true, summary: 'Delivered 1 of 2 messages: 1 text.', undeliveredCount: 1, sentMessageIds: [7], sentItems: [] });
      const result = await callSend({ messages: ['done', 'details'], end_turn: true });
      assert.notEqual(result.isError, true);
      assert.ok(!firstText(result).includes(sendEndTurnConfirmation));
      assert.equal(firstText(result), `Delivered 1 of 2 messages: 1 text.\n${sendEndTurnNotAppliedText}`);
    });

    it('a failed delivery and an unknown one with end_turn: true → an error, no confirmation', async () => {
      fixture.messageSendHandler.current = async () => ({ ok: false, error: 'Nothing was sent: Telegram refused.' });
      const failed = await callSend({ messages: ['done'], end_turn: true });
      assert.equal(failed.isError, true);
      assert.ok(!JSON.stringify(failed).includes(sendEndTurnConfirmation));
      fixture.messageSendHandler.current = async () => ({ ok: false, kind: 'deliveryUnknown', error: 'The connection dropped.', sentMessageIds: [], sentItems: [], certainlyMissingCount: 0 });
      const unknown = await callSend({ messages: ['done'], end_turn: true });
      assert.ok(!JSON.stringify(unknown).includes(sendEndTurnConfirmation));
    });

    it('no end_turn, or end_turn: false → the summary alone', async () => {
      assert.equal(firstText(await callSend({ messages: ['progress'] })), 'Delivered 1 messages to the topic.');
      assert.equal(firstText(await callSend({ messages: ['progress'], end_turn: false })), 'Delivered 1 messages to the topic.');
    });

    it('a non-boolean end_turn is refused and nothing is sent', async () => {
      const result = await callSend({ messages: ['done'], end_turn: 'yes' });
      assert.equal(result.isError, true);
      assert.equal(fixture.messageSendCalls.length, 0);
    });
  });

  it('send_messages_to_user rejects a cross-thread threadKey (scope isolation)', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: ['x'], threadKey: threadBKey },
      });
      assert.equal(result.isError, true);
      assert.equal(fixture.messageSendCalls.length, 0, 'no send when the threadKey is out of scope');
    } finally {
      await client.close();
    }
  });

  it('directory-scoped send_messages_to_user maps as_file→asFile and injects the authorized directory', async () => {
    // MCP-layer mapping only (the stub does not touch the fs), so no Linux gate / real file needed.
    fixture.boundThreads.set(fixture.fileWorkDir, [threadAKey]);
    const token = buildSchedulerMcpToken(secret, { kind: 'dir', directory: fixture.fileWorkDir });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: [{ path: 'clip.mp4', text: 'a caption', as_file: true }] },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.equal(fixture.messageSendCalls.length, 1);
      assert.equal(fixture.messageSendCalls[0].threadKey, threadAKey);
      assert.deepEqual(fixture.messageSendCalls[0].options.messages, [
        { path: 'clip.mp4', text: 'a caption', asFile: true },
      ]);
      assert.equal(fixture.messageSendCalls[0].options.authorizedWorkDir, fixture.fileWorkDir);
    } finally {
      await client.close();
    }
  });

  it('thread-scoped send_messages_to_user maps as_file→asFile but injects no authorized directory', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: [{ path: 'clip.mp4', as_file: true }] },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.equal(fixture.messageSendCalls.length, 1);
      assert.deepEqual(fixture.messageSendCalls[0].options.messages, [{ path: 'clip.mp4', asFile: true }]);
      assert.equal(fixture.messageSendCalls[0].options.authorizedWorkDir, undefined);
    } finally {
      await client.close();
    }
  });

  linuxIt('directory-scoped send_messages_to_user composes with secure file delivery and rejects traversal', async () => {
    fs.writeFileSync(path.join(fixture.fileWorkDir, 'inside.png'), insidePhotoBytes);
    fs.writeFileSync(path.join(fakeHome, 'outside.png'), 'outside');
    fixture.boundThreads.set(fixture.fileWorkDir, [threadAKey]);
    fixture.messageSendHandler.current = createSendMessagesToThread<string>({
      resolveTarget: (threadKey) => ({ ok: true, target: threadKey }),
      sendChunk: async () => ({ kind: 'sent', messageId: 1 }),
      sendFiles: fixture.fileSendHandler.current,
      splitMessage,
      maxMessageLength: 4_096,
      measureRendered: (message) => message.length,
      postInTurn: postAtOnce,
      checkIsAgentMessage: () => true,
      recordAgentMessages: async () => {},
    });
    const token = buildSchedulerMcpToken(secret, { kind: 'dir', directory: fixture.fileWorkDir });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const accepted = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: [{ path: 'inside.png', text: 'caption' }] },
      });
      assert.notEqual(accepted.isError, true, firstText(accepted));
      assert.deepEqual(fixture.fileSendGatewayCalls, [
        {
          method: 'sendPhoto',
          target: threadAKey,
          source: { filename: 'inside.png', sizeBytes: insidePhotoBytes.length, contents: insidePhotoBytes.toString('utf8') },
          caption: 'caption',
        },
      ]);
      assert.equal(fixture.messageSendCalls[0].options.authorizedWorkDir, fixture.fileWorkDir);

      const rejected = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: [{ path: '../outside.png' }] },
      });
      assert.equal(rejected.isError, true);
      assert.match(firstText(rejected), /outside the bound folder/i);
      assert.equal(fixture.fileSendGatewayCalls.length, 1, 'rejected traversal must not reach Telegram');
    } finally {
      await client.close();
    }
  });

  it('directory-scoped send_messages_to_user checks reply_to against the topic the call names, not another topic of the folder', async () => {
    fixture.boundThreads.set(fixture.fileWorkDir, [threadAKey, threadBKey]);
    const questionId = 650;
    const sentReplyTargets: Array<[string, number | undefined]> = [];
    fixture.messageSendHandler.current = createSendMessagesToThread<string>({
      resolveTarget: (threadKey) => ({ ok: true, target: threadKey }),
      sendChunk: async (target, _chunk, _signal, replyToMessageId) => {
        sentReplyTargets.push([target, replyToMessageId]);
        return { kind: 'sent', messageId: 700 + sentReplyTargets.length };
      },
      sendFiles: fixture.fileSendHandler.current,
      splitMessage,
      maxMessageLength: 4_096,
      measureRendered: (message) => message.length,
      postInTurn: postAtOnce,
      checkIsAgentMessage: (target, messageId) => target === threadAKey && messageId === questionId,
      recordAgentMessages: async () => {},
    });
    const client = await buildClient(fixture.handle.port, buildSchedulerMcpToken(secret, { kind: 'dir', directory: fixture.fileWorkDir }));
    const remind = async (threadKey: string): Promise<string> =>
      firstText(await client.callTool({ name: 'send_messages_to_user', arguments: { messages: ['still waiting'], reply_to: questionId, threadKey } }));
    try {
      assert.equal(
        await remind(threadBKey),
        `Delivered 1 message: 1 text. Message id: 701. Reminding the user of it later → reply_to: 701.\nreply_to ${questionId}: not one of your recent messages in this topic; sent without a reply.`,
      );
      assert.equal(await remind(threadAKey), 'Delivered 1 message: 1 text. Message id: 702.', 'linked in its own topic');
      assert.deepEqual(sentReplyTargets, [[threadBKey, undefined], [threadAKey, questionId]]);
    } finally {
      await client.close();
    }
  });

  it('send_messages_to_user coerces a bridge-stringified mixed array (OpenCode quirk)', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      // OpenCode serialized the WHOLE messages array as one raw JSON STRING (live-verify
      // 2026-09: object + object + bare string). The preprocess must parse it, and the
      // per-item union must still validate the mixed objects/strings inside.
      const stringified = JSON.stringify([
        { text: 'digest 1/3', path: 'hero.png' },
        { text: 'digest 2/3', path: 'README.md', as_file: true },
        'digest 3/3 — plain text',
      ]);
      const result = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: stringified },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.equal(fixture.messageSendCalls.length, 1);
      // Same routed items as the equivalent REAL array: attachments carry path/asFile,
      // the bare string stays a text item, order preserved.
      assert.deepEqual(fixture.messageSendCalls[0].options.messages, [
        { text: 'digest 1/3', path: 'hero.png' },
        { text: 'digest 2/3', path: 'README.md', asFile: true },
        'digest 3/3 — plain text',
      ]);
    } finally {
      await client.close();
    }
  });

  it('send_messages_to_user coerces a lone bare string into one text message', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: 'just one line' },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.equal(fixture.messageSendCalls.length, 1);
      assert.deepEqual(fixture.messageSendCalls[0].options.messages, ['just one line']);
    } finally {
      await client.close();
    }
  });

  linuxIt('send_file_to_user routes a single MP4 to sendVideo with its caption', async () => {
    fs.writeFileSync(path.join(fixture.fileWorkDir, 'clip.mp4'), 'video');
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['clip.mp4'], caption: 'clip caption' },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.deepEqual(fixture.fileSendGatewayCalls, [
        {
          method: 'sendVideo',
          target: threadAKey,
          source: { filename: 'clip.mp4', sizeBytes: 5, contents: 'video' },
          caption: 'clip caption',
        },
      ]);
      assert.deepEqual(fixture.recordedMessageIds, [mcpSingleMessageId]);
    } finally {
      await client.close();
    }
  });

  linuxIt('send_file_to_user coerces bridge-stringified paths (JSON string and bare string)', async () => {
    fs.writeFileSync(path.join(fixture.fileWorkDir, 'clip.mp4'), 'video');
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      // Some MCP bridges serialize array arguments as a raw JSON STRING.
      const jsonStringResult = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: '["clip.mp4"]', caption: 'stringified array' },
      });
      assert.notEqual(jsonStringResult.isError, true, firstText(jsonStringResult));
      assert.equal(fixture.fileSendGatewayCalls.length, 1);
      assert.equal(fixture.fileSendGatewayCalls[0]?.method, 'sendVideo');

      // A bare single path string wraps into a one-element array.
      const bareStringResult = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: 'clip.mp4' },
      });
      assert.notEqual(bareStringResult.isError, true, firstText(bareStringResult));
      assert.equal(fixture.fileSendGatewayCalls.length, 2);
      assert.equal(fixture.fileSendGatewayCalls[1]?.method, 'sendVideo');
    } finally {
      await client.close();
    }
  });

  linuxIt('send_file_to_user routes a PNG+MP4 album as photo then video with one caption', async () => {
    fs.writeFileSync(path.join(fixture.fileWorkDir, 'chart.png'), chartPhotoBytes);
    fs.writeFileSync(path.join(fixture.fileWorkDir, 'clip.mp4'), 'video');
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['chart.png', 'clip.mp4'], caption: 'album caption' },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.deepEqual(fixture.fileSendGatewayCalls, [
        {
          method: 'sendMediaGroup',
          target: threadAKey,
          mediaGroup: {
            kind: 'photoVideo',
            media: [
              {
                type: 'photo',
                media: { filename: 'chart.png', sizeBytes: chartPhotoBytes.length, contents: chartPhotoBytes.toString('utf8') },
                caption: 'album caption',
              },
              {
                type: 'video',
                media: { filename: 'clip.mp4', sizeBytes: 5, contents: 'video' },
              },
            ],
          },
        },
      ]);
      assert.deepEqual(fixture.recordedMessageIds, mcpAlbumMessageIds);
    } finally {
      await client.close();
    }
  });

  linuxIt('send_file_to_user routes an as_file MP4 to sendDocument', async () => {
    fs.writeFileSync(path.join(fixture.fileWorkDir, 'clip.mp4'), 'video');
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['clip.mp4'], as_file: true },
      });
      assert.notEqual(result.isError, true, firstText(result));
      assert.deepEqual(fixture.fileSendGatewayCalls, [
        {
          method: 'sendDocument',
          target: threadAKey,
          source: { filename: 'clip.mp4', sizeBytes: 5, contents: 'video' },
        },
      ]);
      assert.deepEqual(fixture.recordedMessageIds, [mcpSingleMessageId]);
    } finally {
      await client.close();
    }
  });

  linuxIt('directory-scoped send_file_to_user forwards its canonical authorized directory', async () => {
    fs.writeFileSync(path.join(fixture.fileWorkDir, 'clip.mp4'), 'video');
    fixture.boundThreads.set(fixture.fileWorkDir, [threadAKey]);
    const token = buildSchedulerMcpToken(secret, {
      kind: 'dir',
      directory: fixture.fileWorkDir,
    });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['clip.mp4'] },
      });

      assert.notEqual(result.isError, true, firstText(result));
      assert.equal(fixture.fileSendCalls.length, 1);
      assert.equal(fixture.fileSendCalls[0].threadKey, threadAKey);
      assert.equal(fixture.fileSendCalls[0].options.authorizedWorkDir, fixture.fileWorkDir);
      assert.ok(fixture.fileSendCalls[0].options.signal instanceof AbortSignal);
    } finally {
      await client.close();
    }
  });

  it('returns deliveryUnknown as machine-readable non-error output that forbids retry', async () => {
    fixture.fileSendHandler.current = async () => ({
      ok: false,
      kind: 'deliveryUnknown',
      error: 'Telegram may already have accepted this delivery; MUST NOT retry automatically.',
    });
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['ambiguous.bin'] },
      });
      const parsedResult = CallToolResultSchema.parse(result);

      assert.notEqual(parsedResult.isError, true, firstText(result));
      assert.deepEqual(parsedResult.structuredContent, {
        kind: 'deliveryUnknown',
        retryable: false,
        // Claude Code 2.1.357 hands the model the structured half alone (measured): without the text there, no item is named to the agent.
        message: firstText(result),
      });
      assert.match(firstText(result), /must not retry automatically/i);
    } finally {
      await client.close();
    }
  });

  it('returns message deliveryUnknown as machine-readable non-error output that forbids retry', async () => {
    fixture.messageSendHandler.current = async () => ({
      ok: false,
      kind: 'deliveryUnknown',
      error: 'Telegram may already have accepted this message; MUST NOT retry automatically.',
    });
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const result = await client.callTool({
        name: 'send_messages_to_user',
        arguments: { messages: [{ path: 'ambiguous.bin' }] },
      });
      const parsedResult = CallToolResultSchema.parse(result);

      assert.notEqual(parsedResult.isError, true, firstText(result));
      assert.deepEqual(parsedResult.structuredContent, {
        kind: 'deliveryUnknown',
        retryable: false,
        // Claude Code 2.1.357 hands the model the structured half alone (measured): without the text there, no item is named to the agent.
        message: firstText(result),
      });
      assert.match(firstText(result), /must not retry automatically/i);
    } finally {
      await client.close();
    }
  });

  describe('the client\'s own timeout (TGC-58): the agent gets its answer before its client gives up on the call', () => {
    /** A client that waits this long for a call, and says so in the header the bot's MCP entry carries. */
    const patienceMs = 3_000;
    const callWithPatience = async (name: string, args: Record<string, unknown>): Promise<CallToolResult> => {
      const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
      const client = await buildClient(fixture.handle.port, token, undefined, undefined, { 'x-charness-mcp-call-timeout-ms': `${patienceMs}` });
      try {
        return CallToolResultSchema.parse(await client.callTool({ name, arguments: args }, undefined, { timeout: patienceMs }));
      } finally {
        await client.close();
      }
    };

    it('send_messages_to_user: a photo Telegram never answers — the agent still reads what landed, what is unknown and what was not sent', async () => {
      const warned = mock.method(console, 'warn', () => {});
      const sent: string[] = [];
      fixture.messageSendHandler.current = createSendMessagesToThread<string>({
        resolveTarget: (threadKey) => ({ ok: true, target: threadKey }),
        sendChunk: async (_target, chunk) => { sent.push(chunk); return { kind: 'sent', messageId: sent.length }; },
        sendFiles: () => new Promise(() => {}),
        splitMessage: (text) => [text],
        maxMessageLength: 4096,
        measureRendered: (chunk) => chunk.length,
        postInTurn: postAtOnce,
        checkIsAgentMessage: () => true,
        recordAgentMessages: async () => {},
      });
      try {
        const result = await callWithPatience('send_messages_to_user', { messages: ['intro', { path: 'b.png' }, 'outro'] });
        assert.equal(result.structuredContent?.kind, 'deliveryUnknown');
        for (const half of [firstText(result), String(result.structuredContent?.message)]) {
          assert.match(half, /^Delivered 1 of 2 messages \(1 of unknown outcome\): 1 text\./);
          assert.match(half, /\nItem 2 \(b\.png\): delivery unknown — /);
          assert.match(half, /\nNot sent, the time of this call ran out: item 3\. Send it in another call\./);
        }
        assert.deepEqual(sent, ['intro']);
      } finally {
        warned.mock.restore();
      }
    });

    it('send_file_to_user: an upload that is still going out is taken back and said not to be sent; one Telegram has but does not confirm is unknown', async () => {
      const warned = mock.method(console, 'warn', () => {});
      try {
        fixture.fileSendHandler.current = (_threadKey, options) => new Promise((_resolve, reject) => {
          options.signal?.addEventListener('abort', () => reject(getAbortError(options.signal as AbortSignal)), { once: true });
        });
        const takenBack = await callWithPatience('send_file_to_user', { paths: ['big.mp4'] });
        assert.equal(takenBack.isError, true);
        assert.match(firstText(takenBack), /^Not sent: the time of this call ran out before the upload finished/);

        fixture.fileSendHandler.current = () => new Promise(() => {});
        const unknown = await callWithPatience('send_file_to_user', { paths: ['big.mp4'] });
        assert.equal(unknown.structuredContent?.kind, 'deliveryUnknown');
        assert.match(firstText(unknown), /may already be in the topic/);
      } finally {
        warned.mock.restore();
      }
    });

    it('a client that does not say how long it waits is taken for one that waits 60 s: an agent started before the bot raised the wait', async () => {
      const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
      for (const [headerValue, expected] of [[undefined, 60_000], ['290000', 290_000], ['soon', 60_000], ['0', 60_000], ['1e9', 60_000]] as const) {
        const client = await buildClient(fixture.handle.port, token, undefined, undefined, headerValue === undefined ? {} : { 'x-charness-mcp-call-timeout-ms': headerValue });
        try {
          await client.callTool({ name: 'answer_request', arguments: { requestId: 'req_AbCd1234', kind: 'final', body: 'hi' } });
          assert.equal(fixture.answerWaits.at(-1), expected, `${headerValue}`);
          await client.callTool({ name: 'send_messages_to_user', arguments: { messages: ['hi'] } });
          assert.equal(fixture.messageSendCalls.at(-1)?.options.origin, 'send_messages_to_user');
        } finally {
          await client.close();
        }
      }
    });
  });

  it('canceling a real HTTP file-send call aborts the service signal', async () => {
    let markFileSendStarted = () => {};
    let markServerSignalAborted = () => {};
    const fileSendStarted = new Promise<void>((resolve) => { markFileSendStarted = resolve; });
    const serverSignalAborted = new Promise<void>((resolve) => { markServerSignalAborted = resolve; });
    fixture.fileSendHandler.current = async (_threadKey, options) => {
      const signal = options.signal;
      assert.ok(signal, 'the MCP request signal must reach the file-send service');
      markFileSendStarted();
      return new Promise((_resolve, reject) => {
        const handleAbort = () => {
          markServerSignalAborted();
          reject(signal.reason);
        };
        signal.addEventListener('abort', handleAbort, { once: true });
        if (signal.aborted) handleAbort();
      });
    };
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const controller = new AbortController();
    try {
      const result = client.callTool(
        {
          name: 'send_file_to_user',
          arguments: { paths: ['unused.bin'] },
        },
        CallToolResultSchema,
        { signal: controller.signal },
      );
      await fileSendStarted;
      controller.abort();

      await assert.rejects(result, /AbortError: This operation was aborted/);
      assert.equal(
        await checkPromiseResolvesWithin(serverSignalAborted, schedulerMcpStopTimeoutMs),
        true,
        'the canceled HTTP request must abort the server-side tool signal',
      );
    } finally {
      controller.abort();
      await client.close();
    }
  });

  it('suppresses an inactive late cancellation but cancels the active reused request', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const clientId = 'reused-request-client';
    fixture.fileSendHandler.current = async () => ({ ok: true, summary: 'first completed', sentKinds: ['document'] });
    const firstClient = await buildClient(fixture.handle.port, token, clientId);
    try {
      const firstResult = await firstClient.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['first.bin'] },
      });
      assert.equal(firstText(firstResult), 'first completed');
    } finally {
      await firstClient.close();
    }

    await sendCancellationNotification(
      fixture.handle.port,
      token,
      clientId,
      1,
      'stale cancellation for the inactive completed generation',
    );

    let markReusedRequestStarted = () => {};
    let markReusedRequestAborted = () => {};
    const reusedRequestStarted = new Promise<void>((resolve) => {
      markReusedRequestStarted = resolve;
    });
    const reusedRequestAborted = new Promise<void>((resolve) => {
      markReusedRequestAborted = resolve;
    });
    let reusedRequestSignal: AbortSignal | undefined;
    fixture.fileSendHandler.current = async (_threadKey, options) => {
      const signal = options.signal;
      assert.ok(signal);
      reusedRequestSignal = signal;
      markReusedRequestStarted();
      return new Promise((_resolve, reject) => {
        const handleAbort = () => {
          markReusedRequestAborted();
          reject(signal.reason);
        };
        signal.addEventListener('abort', handleAbort, { once: true });
        if (signal.aborted) handleAbort();
      });
    };

    const reusedClient = await buildClient(fixture.handle.port, token, clientId);
    try {
      const reusedResultSettled = reusedClient.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['reused.bin'] },
      }).then(() => undefined, () => undefined);
      await reusedRequestStarted;
      assert.equal(
        reusedRequestSignal?.aborted,
        false,
        'the inactive late cancellation must not poison the reused request',
      );

      await sendCancellationNotification(
        fixture.handle.port,
        token,
        clientId,
        1,
        'legitimate cancellation for the active reused generation',
      );
      assert.equal(
        await checkPromiseResolvesWithin(reusedRequestAborted, schedulerMcpStopTimeoutMs),
        true,
        'the active reused request must receive its legitimate cancellation',
      );
      assert.equal(reusedRequestSignal?.aborted, true);
      await reusedResultSettled;
    } finally {
      await reusedClient.close();
    }
  });

  it('identifies a client that still sends the pre-rename client-id header, and says so once', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const clientId = 'pre-rename-client';
    let markStarted = () => {};
    let markAborted = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const aborted = new Promise<void>((resolve) => {
      markAborted = resolve;
    });
    fixture.fileSendHandler.current = async (_threadKey, options) => {
      const signal = options.signal;
      assert.ok(signal);
      markStarted();
      return new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => {
          markAborted();
          reject(signal.reason);
        }, { once: true });
      });
    };
    resetLegacyNameState();
    const stderrChunks: string[] = [];
    const originalStderrWrite = process.stderr.write;
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrChunks.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;

    const client = await buildClient(fixture.handle.port, token, clientId, legacySchedulerMcpClientIdHeader);
    try {
      const settled = client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['legacy.bin'] },
      }).then(() => undefined, () => undefined);
      await started;

      // The cancellation names the SAME client id under the NEW header: it can only reach the request
      // if the server read the old header as that client's identity.
      await sendCancellationNotification(fixture.handle.port, token, clientId, 1, 'cancel via the new header');

      assert.equal(await checkPromiseResolvesWithin(aborted, schedulerMcpStopTimeoutMs), true);
      await settled;
    } finally {
      process.stderr.write = originalStderrWrite;
      await client.close();
    }

    const deprecations = stderrChunks.filter((chunk) => chunk.includes(legacySchedulerMcpClientIdHeader));
    assert.equal(deprecations.length, 1, 'announced once, not per request');
    assert.match(deprecations[0], /x-charness-mcp-client-id/);
    assert.match(deprecations[0], /MIGRATION_RENAME_TO_CHARNESS\.md/);
  });

  it('records abnormal response closure before abort so late cancellation cannot poison ID reuse', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const clientId = 'abnormal-close-client';
    const requestId = 77;
    let markFirstRequestStarted = () => {};
    let markFirstRequestAborted = () => {};
    const firstRequestStarted = new Promise<void>((resolve) => {
      markFirstRequestStarted = resolve;
    });
    const firstRequestAborted = new Promise<void>((resolve) => {
      markFirstRequestAborted = resolve;
    });
    let firstRequestSignal: AbortSignal | undefined;
    let wasReusedRequestAbortedOnEntry: boolean | undefined;
    let serviceCallCount = 0;
    fixture.fileSendHandler.current = async (_threadKey, options) => {
      const signal = options.signal;
      assert.ok(signal);
      serviceCallCount += 1;
      if (serviceCallCount === 1) {
        firstRequestSignal = signal;
        markFirstRequestStarted();
        return new Promise((_resolve, reject) => {
          const handleAbort = () => {
            markFirstRequestAborted();
            reject(signal.reason);
          };
          signal.addEventListener('abort', handleAbort, { once: true });
          if (signal.aborted) handleAbort();
        });
      }

      wasReusedRequestAbortedOnEntry = signal.aborted;
      assert.equal(signal.aborted, false, 'the late cancellation must not pre-cancel the reused request');
      return { ok: true, summary: 'reused request entered un-aborted', sentKinds: ['document'] };
    };

    const abnormalCall = startRawFileSendCall(
      fixture.handle.port,
      token,
      clientId,
      requestId,
      'abnormal.bin',
    );
    void abnormalCall.response.catch(() => undefined);
    await firstRequestStarted;
    abnormalCall.request.destroy();

    assert.equal(
      await checkPromiseResolvesWithin(firstRequestAborted, schedulerMcpStopTimeoutMs),
      true,
      'abnormal client closure must abort the active server signal',
    );
    assert.equal(firstRequestSignal?.aborted, true);

    await sendCancellationNotification(
      fixture.handle.port,
      token,
      clientId,
      requestId,
      'late cancellation after abnormal closure',
    );
    const reusedCall = startRawFileSendCall(
      fixture.handle.port,
      token,
      clientId,
      requestId,
      'reused-after-abnormal.bin',
    );
    const reusedResponse = await reusedCall.response;

    assert.equal(reusedResponse.statusCode, 200, reusedResponse.body);
    assert.equal(serviceCallCount, 2, 'the reused call must enter the service');
    assert.equal(wasReusedRequestAbortedOnEntry, false);
  });

  it('isolates equal request IDs from two clients that share one bearer token', async () => {
    const serverSignals: AbortSignal[] = [];
    const startedResolvers: Array<() => void> = [];
    const abortedResolvers: Array<() => void> = [];
    const started = [0, 1].map(() => new Promise<void>((resolve) => {
      startedResolvers.push(resolve);
    }));
    const aborted = [0, 1].map(() => new Promise<void>((resolve) => {
      abortedResolvers.push(resolve);
    }));
    let releaseSecond = () => {};
    fixture.fileSendHandler.current = async (_threadKey, options) => {
      const signal = options.signal;
      assert.ok(signal);
      const callIndex = serverSignals.length;
      serverSignals.push(signal);
      startedResolvers[callIndex]();
      return new Promise((resolve, reject) => {
        const handleAbort = () => {
          abortedResolvers[callIndex]();
          reject(signal.reason);
        };
        signal.addEventListener('abort', handleAbort, { once: true });
        if (signal.aborted) handleAbort();
        if (callIndex === 1) {
          releaseSecond = () => resolve({ ok: true, summary: 'second delivered', sentKinds: ['document'] });
        }
      });
    };
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const firstClient = await buildClient(fixture.handle.port, token, 'client-a');
    const secondClient = await buildClient(fixture.handle.port, token, 'client-b');
    const firstController = new AbortController();
    try {
      const firstResult = firstClient.callTool(
        { name: 'send_file_to_user', arguments: { paths: ['first.bin'] } },
        CallToolResultSchema,
        { signal: firstController.signal },
      );
      await started[0];
      const secondResult = secondClient.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['second.bin'] },
      });
      await started[1];

      firstController.abort();
      await assert.rejects(firstResult, /AbortError: This operation was aborted/);
      assert.equal(
        await checkPromiseResolvesWithin(aborted[0], schedulerMcpStopTimeoutMs),
        true,
        'the canceled client must abort its server request',
      );
      assert.equal(serverSignals[0].aborted, true);
      assert.equal(serverSignals[1].aborted, false, 'one client must not cancel another client\'s equal request ID');

      releaseSecond();
      const secondToolResult = await secondResult;
      assert.notEqual(secondToolResult.isError, true, firstText(secondToolResult));
      assert.equal(firstText(secondToolResult), 'second delivered');
    } finally {
      firstController.abort();
      releaseSecond();
      await firstClient.close();
      await secondClient.close();
    }
  });

  it('applies a cancellation notification that arrives before request registration', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const clientId = 'pre-cancel-client';
    await sendCancellationNotification(fixture.handle.port, token, clientId, 1);
    const client = await buildClient(fixture.handle.port, token, clientId);
    try {
      const result = await client.callTool({
        name: 'send_file_to_user',
        arguments: { paths: ['must-not-send.bin'] },
      });

      assert.equal(result.isError, true);
      assert.match(firstText(result), /abort|cancel/i);
      assert.equal(fixture.fileSendCalls.length, 0, 'a pre-cancelled request must not enter the service');
    } finally {
      await client.close();
    }
  });

  it('thread-scope: create (cron + once + N-times) → list → cancel → list empty', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);

    const futureIso = new Date(Date.now() + 5 * 60_000).toISOString();
    const cronResult = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Daily', cron: '0 9 * * *', prompt: 'standup' },
    });
    assert.notEqual(cronResult.isError, true, firstText(cronResult));
    const dailyRecord = fixture.armed.find((r) => r.name === 'Daily');
    assert.ok(dailyRecord);
    assert.equal(
      firstText(cronResult),
      `Scheduled "Daily": daily at 09:00; next: ${getExpectedNextStamp(dailyRecord)}\nid: ${dailyRecord.id}`,
      'one human line — what and when — then the id the agent cancels by',
    );

    const onceResult = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'OneShot', onceAt: futureIso, prompt: 'fire once' },
    });
    assert.notEqual(onceResult.isError, true, firstText(onceResult));

    const ntimesResult = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Thrice', cron: '0 */6 * * *', repeatCount: 3, prompt: 'thrice' },
    });
    assert.notEqual(ntimesResult.isError, true, firstText(ntimesResult));

    // All three armed and persisted to the right thread.
    assert.equal(fixture.armed.length, 3);
    assert.equal(fixture.store.getThreadSchedules(makeTelegramKey(-1001234567890, 11)).length, 3);

    const listResult = await client.callTool({ name: 'schedule_list', arguments: {} });
    const listText = firstText(listResult);
    assert.match(listText, /Daily/);
    assert.match(listText, /OneShot/);
    assert.match(listText, /Thrice/);
    assert.match(listText, /3 runs left/);

    // Cancel the cron one by its real id.
    const dailyId = fixture.armed.find((r) => r.name === 'Daily')?.id;
    assert.ok(dailyId);
    const cancelResult = await client.callTool({ name: 'schedule_cancel', arguments: { id: dailyId } });
    assert.notEqual(cancelResult.isError, true, firstText(cancelResult));
    assert.match(firstText(cancelResult), /Cancelled "Daily"/);
    assert.ok(fixture.disarmed.includes(dailyId));

    // Cancel the remaining two.
    for (const name of ['OneShot', 'Thrice']) {
      const id = fixture.armed.find((r) => r.name === name)?.id;
      assert.ok(id);
      await client.callTool({ name: 'schedule_cancel', arguments: { id } });
    }
    const emptyList = await client.callTool({ name: 'schedule_list', arguments: {} });
    assert.match(firstText(emptyList), /No schedules/);

    await client.close();
  });

  it('thread-scope: checkCommand creates a watchdog check that list shows with its state', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: {
        name: 'API health',
        cron: '*/5 * * * *',
        prompt: 'Restart the API.',
        checkCommand: '  curl -fsS http://127.0.0.1:8080/health  ',
        checkTimeoutSeconds: 15,
      },
    });
    assert.notEqual(result.isError, true, firstText(result));
    const record = fixture.armed.find((r) => r.name === 'API health');
    assert.ok(record);
    assert.equal(record.deliveryKind, 'check');
    assert.equal(record.checkCommand, 'curl -fsS http://127.0.0.1:8080/health');
    assert.equal(record.checkTimeoutSec, 15);
    assert.equal(
      firstText(result),
      `Scheduled "API health": checks every 5m; next: ${getExpectedNextStamp(record)}\nid: ${record.id}`,
      'no command in the confirmation the topic shows',
    );
    assert.doesNotMatch(firstText(result), /curl/);

    // A check counts against the agent's cap and is listed like any agent job — with its command, for the agent.
    const listText = firstText(await client.callTool({ name: 'schedule_list', arguments: {} }));
    assert.match(listText, /API health/);
    assert.match(listText, /check: `curl -fsS http:\/\/127\.0\.0\.1:8080\/health` \(passing\)/);
    await client.close();
  });

  it('thread-scope: checkTimeoutSeconds without checkCommand is ignored with a note', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Plain', cron: '0 9 * * *', prompt: 'p', checkTimeoutSeconds: 15 },
    });
    assert.notEqual(result.isError, true, firstText(result));
    assert.match(firstText(result), /checkTimeoutSeconds was ignored/);
    const record = fixture.armed.find((r) => r.name === 'Plain');
    assert.ok(record);
    assert.equal(record.deliveryKind, undefined);
    assert.equal(record.checkTimeoutSec, undefined);
    await client.close();
  });

  it('thread-scope: a worker watch with statusWorkerRunDir keeps its status source and its interval, and list shows it', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: {
        name: 'watch builder S2',
        cron: '*/5 * * * *',
        prompt: 'Read the worker result.',
        checkCommand: 'kill -0 4242',
        statusWorkerRunDir: '  /runs/builder-s2  ',
        statusEveryMinutes: 30,
      },
    });
    assert.notEqual(result.isError, true, firstText(result));
    const record = fixture.armed.find((r) => r.name === 'watch builder S2');
    assert.ok(record);
    assert.equal(record.deliveryKind, 'check');
    assert.equal(record.statusWorkerRunDir, '/runs/builder-s2');
    assert.equal(record.statusEveryMinutes, 30);
    assert.equal(record.statusCommand, undefined);
    assert.equal(firstText(result), `Scheduled "watch builder S2": checks every 5m; next: ${getExpectedNextStamp(record)}\nid: ${record.id}`);
    assert.match(firstText(await client.callTool({ name: 'schedule_list', arguments: {} })), /status every 30 min/);
    await client.close();
  });

  it('thread-scope: a status source without statusEveryMinutes defaults to 15 minutes (the record leaves it unset)', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Build progress', cron: '*/5 * * * *', prompt: 'p', checkCommand: 'true', statusCommand: 'tail -n 1 build.log' },
    });
    assert.notEqual(result.isError, true, firstText(result));
    const record = fixture.armed.find((r) => r.name === 'Build progress');
    assert.ok(record);
    assert.equal(record.statusCommand, 'tail -n 1 build.log');
    assert.equal(record.statusEveryMinutes, undefined);
    assert.match(firstText(await client.callTool({ name: 'schedule_list', arguments: {} })), /status every 15 min/);
    await client.close();
  });

  it('thread-scope: both status sources is a tool error and nothing is scheduled', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const armedBefore = fixture.armed.length;
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Both', cron: '*/5 * * * *', prompt: 'p', checkCommand: 'true', statusWorkerRunDir: '/runs/a', statusCommand: 'echo x' },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /ONE status source/);
    assert.equal(fixture.armed.length, armedBefore, 'nothing was armed');
    await client.close();
  });

  it('thread-scope: an older worker-watch recipe armed WITHOUT a status source gets its run directory from its own `find` and the 15-minute rhythm, and the answer says so', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const oldRecipe = workerWatchCheckCommand.replaceAll('<pid>', '4242').replaceAll('<run-dir>', '/runs/old recipe');
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'watch builder S3', cron: '*/10 * * * *', prompt: 'Read the worker result.', checkCommand: oldRecipe },
    });
    assert.notEqual(result.isError, true, firstText(result));
    const record = fixture.armed.find((r) => r.name === 'watch builder S3');
    assert.ok(record);
    assert.equal(record.statusWorkerRunDir, '/runs/old recipe', 'the quoted folder, space and all');
    assert.equal(record.statusEveryMinutes, workerWatchStatusEveryMinutes);
    assert.match(firstText(result), /\n\nℹ️ statusWorkerRunDir was set to "\/runs\/old recipe" \(the run directory of the command's `find`\) and statusEveryMinutes to 15: pass both yourself/);

    const kept = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'watch reviewer', cron: '*/10 * * * *', prompt: 'p', checkCommand: 'kill -0 77 && [ -n "$(find /runs/review -mmin -45)" ]', statusEveryMinutes: 30 },
    });
    assert.equal(fixture.armed.find((r) => r.name === 'watch reviewer')?.statusWorkerRunDir, '/runs/review', 'a bare folder');
    assert.equal(fixture.armed.find((r) => r.name === 'watch reviewer')?.statusEveryMinutes, 30, 'a given rhythm is kept');
    assert.doesNotMatch(firstText(kept), /statusEveryMinutes was ignored/);

    for (const [name, checkCommand, extra] of [
      ['given source', oldRecipe, { statusCommand: 'echo ok' }],
      ['no pid', 'find /runs/x -mmin -45 | grep -q .', {}],
      ['no find', 'kill -0 4242', {}],
    ] as const) {
      const other = await client.callTool({ name: 'schedule_create', arguments: { name, cron: '*/5 * * * *', prompt: 'p', checkCommand, ...extra } });
      assert.notEqual(other.isError, true, firstText(other));
      assert.equal(fixture.armed.find((r) => r.name === name)?.statusWorkerRunDir, undefined, name);
      assert.doesNotMatch(firstText(other), /statusWorkerRunDir was set/, name);
    }
    await client.close();
  });

  it('thread-scope: status fields without checkCommand, or an interval without a source, are ignored with a note', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);

    const withoutCheck = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Plain status', cron: '0 9 * * *', prompt: 'p', statusWorkerRunDir: '/runs/a', statusEveryMinutes: 20 },
    });
    assert.notEqual(withoutCheck.isError, true, firstText(withoutCheck));
    assert.match(firstText(withoutCheck), /statusWorkerRunDir \/ statusCommand was ignored/);
    assert.match(firstText(withoutCheck), /statusEveryMinutes was ignored/);
    const plain = fixture.armed.find((r) => r.name === 'Plain status');
    assert.ok(plain);
    assert.equal(plain.statusWorkerRunDir, undefined);
    assert.equal(plain.statusEveryMinutes, undefined);
    assert.doesNotMatch(firstText(withoutCheck), /status every/);

    const withoutSource = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Plain check', cron: '*/5 * * * *', prompt: 'p', checkCommand: 'true', statusEveryMinutes: 20 },
    });
    assert.notEqual(withoutSource.isError, true, firstText(withoutSource));
    assert.match(firstText(withoutSource), /statusEveryMinutes was ignored/);
    assert.equal(fixture.armed.find((r) => r.name === 'Plain check')?.statusEveryMinutes, undefined);
    await client.close();
  });

  it('thread-scope: statusEveryMinutes is a whole number of 5 to 240 minutes', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    for (const statusEveryMinutes of [4, 241, 7.5]) {
      const result = await client.callTool({
        name: 'schedule_create',
        arguments: { name: `Interval ${statusEveryMinutes}`, cron: '*/5 * * * *', prompt: 'p', checkCommand: 'true', statusWorkerRunDir: '/runs/a', statusEveryMinutes },
      });
      assert.equal(result.isError, true, `${statusEveryMinutes} is refused`);
    }
    for (const statusEveryMinutes of [5, 240]) {
      const result = await client.callTool({
        name: 'schedule_create',
        arguments: { name: `Interval ${statusEveryMinutes}`, cron: '*/5 * * * *', prompt: 'p', checkCommand: 'true', statusWorkerRunDir: '/runs/a', statusEveryMinutes },
      });
      assert.notEqual(result.isError, true, `${statusEveryMinutes} is accepted: ${firstText(result)}`);
    }
    await client.close();
  });

  it('thread-scope: create with a mismatching threadKey arg errors', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Wrong', cron: '0 9 * * *', prompt: 'p', threadKey: threadBKey },
    });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /does not match/);
    assert.equal(fixture.armed.length, 0);
    await client.close();
  });

  it('thread-scope: cannot cancel a job owned by another thread', async () => {
    // Seed a job on thread B directly in the store.
    const created = await (await import('../scheduler/store')).createScheduleForThread(fixture.store, {
      threadKey: makeTelegramKey(-1001234567890, 22),
      name: 'BJob',
      spec: { kind: 'cron', cronExpr: '0 9 * * *' },
      prompt: 'p',
      createdBy: 'agent',
      nowMs: Date.now(),
    });
    assert.ok(created.ok);

    // A thread-A-scoped client must not be able to cancel B's job.
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({ name: 'schedule_cancel', arguments: { id: created.record.id } });
    assert.equal(result.isError, true);
    assert.match(firstText(result), /no schedule with id/);
    // Still present (not deleted by the cross-thread attempt).
    assert.ok(fixture.store.getSchedules()[created.record.id]);
    await client.close();
  });

  it('dir-scope: 2 bound threads → create needs threadKey, then works', async () => {
    const directory = '/work/shared';
    fixture.boundThreads.set(directory, [threadAKey, threadBKey]);
    const token = buildSchedulerMcpToken(secret, { kind: 'dir', directory });
    const client = await buildClient(fixture.handle.port, token);

    // No threadKey → ambiguous → error, nothing armed.
    const ambiguous = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Amb', cron: '0 9 * * *', prompt: 'p' },
    });
    assert.equal(ambiguous.isError, true);
    assert.match(firstText(ambiguous), /2 bound threads/);
    assert.equal(fixture.armed.length, 0);

    // With a valid threadKey → works.
    const ok = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Picked', cron: '0 9 * * *', prompt: 'p', threadKey: threadBKey },
    });
    assert.notEqual(ok.isError, true, firstText(ok));
    assert.equal(fixture.armed.length, 1);
    assert.equal(fixture.armed[0].threadKey, threadBKey);
    await client.close();
  });

  it('dir-scope: exactly 1 bound thread is implicit', async () => {
    const directory = '/work/solo';
    fixture.boundThreads.set(directory, [threadAKey]);
    const token = buildSchedulerMcpToken(secret, { kind: 'dir', directory });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Solo', cron: '0 9 * * *', prompt: 'p' },
    });
    assert.notEqual(result.isError, true, firstText(result));
    assert.equal(fixture.armed.length, 1);
    assert.equal(fixture.armed[0].threadKey, threadAKey);
    await client.close();
  });

  it('one-shot with a redundant repeatCount succeeds first-try (live transcript regression)', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const futureIso = new Date(Date.now() + 60 * 60_000).toISOString();
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'OnceTask', onceAt: futureIso, repeatCount: 1, prompt: 'do it once' },
    });
    assert.notEqual(result.isError, true, firstText(result));
    assert.match(firstText(result), /ignored/i);
    const record = fixture.armed.find((r) => r.name === 'OnceTask');
    assert.ok(record);
    assert.equal(record.spec.kind, 'once');
    // No N-times remainingRuns leaked onto the one-shot.
    assert.equal((record.spec as { remainingRuns?: number }).remainingRuns, undefined);
    await client.close();
  });

  // ── reminders are invisible to the agent (bot-local delivery kind) ──
  //
  // The whole point of `/reminders` is "no agent involvement": a reminder is
  // posted + pinned by the bot and never reaches a session. So the agent must not
  // see one described as a "scheduled prompt" it could act on, and must not be
  // able to delete something the operator created with buttons. Both are asserted
  // over the REAL HTTP tool surface, and each check is paired with a prompt job in
  // the SAME thread so a blanket filter (which would also hide the agent's own
  // jobs) cannot pass.

  async function seedThreadSchedule(
    name: string,
    deliveryKind?: 'reminder',
  ): Promise<ScheduleRecord> {
    const created = await (await import('../scheduler/store')).createScheduleForThread(fixture.store, {
      threadKey: makeTelegramKey(-1001234567890, 11),
      name,
      spec: { kind: 'cron', cronExpr: '0 9 * * *' },
      prompt: `${name} body`,
      createdBy: deliveryKind === 'reminder' ? 'user' : 'agent',
      nowMs: Date.now(),
      ...(deliveryKind !== undefined ? { deliveryKind } : {}),
    });
    assert.ok(created.ok);
    return created.record;
  }

  it('schedule_list hides reminders but still lists the agent-prompt jobs', async () => {
    const reminder = await seedThreadSchedule('Take the pills', 'reminder');
    const promptJob = await seedThreadSchedule('Check the deploy');

    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const listed = firstText(await client.callTool({ name: 'schedule_list', arguments: {} }));

    assert.ok(listed.includes(promptJob.id), `the prompt job must still be listed: "${listed}"`);
    assert.ok(!listed.includes(reminder.id), `the reminder id leaked into the list: "${listed}"`);
    assert.ok(!listed.includes('Take the pills'), `the reminder name leaked into the list: "${listed}"`);
    await client.close();
  });

  it('schedule_list reports an empty topic when its ONLY schedules are reminders', async () => {
    await seedThreadSchedule('Take the pills', 'reminder');

    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({ name: 'schedule_list', arguments: {} });
    assert.notEqual(result.isError, true, firstText(result));
    assert.match(firstText(result), /No schedules for this topic/);
    await client.close();
  });

  it('schedule_cancel treats a reminder id as not found and leaves it armed', async () => {
    const reminder = await seedThreadSchedule('Take the pills', 'reminder');

    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({ name: 'schedule_cancel', arguments: { id: reminder.id } });

    // The SAME not-found wording a missing id gets — from the agent's side the
    // reminder genuinely does not exist, and a distinct refusal would only tell it
    // there is an id here worth retrying.
    assert.equal(result.isError, true);
    assert.match(firstText(result), /no schedule with id/);
    // Untouched: still persisted, and never disarmed.
    assert.ok(fixture.store.getSchedules()[reminder.id], 'the reminder must survive the cancel attempt');
    assert.ok(!fixture.disarmed.includes(reminder.id), 'the reminder must not be disarmed');
    await client.close();
  });

  it('schedule_cancel still cancels a real prompt job in a thread that also holds reminders', async () => {
    const reminder = await seedThreadSchedule('Take the pills', 'reminder');
    const promptJob = await seedThreadSchedule('Check the deploy');

    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({ name: 'schedule_cancel', arguments: { id: promptJob.id } });

    assert.notEqual(result.isError, true, firstText(result));
    assert.equal(fixture.store.getSchedules()[promptJob.id], undefined, 'the prompt job is gone');
    assert.ok(fixture.disarmed.includes(promptJob.id));
    assert.ok(fixture.store.getSchedules()[reminder.id], 'the reminder is untouched');
    await client.close();
  });

  it('schedule_cancel of a check unpins the alerts an earlier version pinned for it; a job without any unpins nothing', async () => {
    const watch = await seedThreadSchedule('watch builder S1');
    await fixture.store.upsertSchedule({ ...watch, deliveryKind: 'check', checkCommand: 'kill -0 1', alertPinMessageIds: [501, 502] });
    const plain = await seedThreadSchedule('Check the deploy');

    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const cancelled = await client.callTool({ name: 'schedule_cancel', arguments: { id: watch.id } });
    assert.notEqual(cancelled.isError, true, firstText(cancelled));
    assert.match(firstText(cancelled), /2 pinned alert\(s\) unpinned/);
    assert.deepEqual(fixture.unpinCalls, [{ threadKey: watch.threadKey, messageIds: [501, 502] }]);

    await client.callTool({ name: 'schedule_cancel', arguments: { id: plain.id } });
    assert.equal(fixture.unpinCalls.length, 1, 'nothing to unpin');
    await client.close();
  });

  it('schedule_cancel counts only the alerts that WERE unpinned, and says which could not be (Telegram did not answer)', async () => {
    const watch = await seedThreadSchedule('watch builder S5');
    await fixture.store.upsertSchedule({ ...watch, deliveryKind: 'check', checkCommand: 'kill -0 1', alertPinMessageIds: [701, 702, 703] });
    fixture.stillPinnedMessageIds.push(702);

    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const cancelled = await client.callTool({ name: 'schedule_cancel', arguments: { id: watch.id } });
    assert.notEqual(cancelled.isError, true, firstText(cancelled));
    assert.equal(
      firstText(cancelled),
      `Cancelled "watch builder S5" (id: ${watch.id}); its 2 pinned alert(s) unpinned; 1 pinned alert(s) could not be unpinned (Telegram did not answer — unpin by hand).`,
    );
    assert.equal(fixture.store.getSchedules()[watch.id], undefined, 'the job is cancelled all the same');

    const allFailed = await seedThreadSchedule('watch builder S6');
    await fixture.store.upsertSchedule({ ...allFailed, deliveryKind: 'check', checkCommand: 'kill -0 1', alertPinMessageIds: [801] });
    fixture.stillPinnedMessageIds.push(801);
    const second = await client.callTool({ name: 'schedule_cancel', arguments: { id: allFailed.id } });
    assert.doesNotMatch(firstText(second), /unpinned;|its \d+ pinned alert\(s\) unpinned/, 'nothing was unpinned, so nothing is claimed');
    assert.match(firstText(second), /1 pinned alert\(s\) could not be unpinned/);
    await client.close();
  });

  it('schedule_cancel of a check deletes its status line; with alert pins too, it says both; a job without a line deletes nothing', async () => {
    const watch = await seedThreadSchedule('watch builder S3');
    await fixture.store.upsertSchedule({
      ...watch,
      deliveryKind: 'check',
      checkCommand: 'kill -0 1',
      statusWorkerRunDir: '/runs/a',
      statusMessageId: 733,
    });
    const alerted = await seedThreadSchedule('watch builder S4');
    await fixture.store.upsertSchedule({
      ...alerted,
      deliveryKind: 'check',
      checkCommand: 'kill -0 2',
      statusWorkerRunDir: '/runs/b',
      statusMessageId: 734,
      alertPinMessageIds: [601],
    });
    const plain = await seedThreadSchedule('Check the deploy');

    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);

    const first = await client.callTool({ name: 'schedule_cancel', arguments: { id: watch.id } });
    assert.notEqual(first.isError, true, firstText(first));
    assert.equal(firstText(first), `Cancelled "watch builder S3" (id: ${watch.id}); its status line deleted.`);
    assert.deepEqual(fixture.deleteCalls, [{ threadKey: watch.threadKey, messageId: 733 }]);
    assert.deepEqual(fixture.unpinCalls, []);

    const second = await client.callTool({ name: 'schedule_cancel', arguments: { id: alerted.id } });
    assert.equal(firstText(second), `Cancelled "watch builder S4" (id: ${alerted.id}); its 1 pinned alert(s) unpinned; its status line deleted.`);
    assert.deepEqual(fixture.unpinCalls, [{ threadKey: alerted.threadKey, messageIds: [601] }]);
    assert.deepEqual(fixture.deleteCalls.map((call) => call.messageId), [733, 734]);

    const third = await client.callTool({ name: 'schedule_cancel', arguments: { id: plain.id } });
    assert.equal(firstText(third), `Cancelled "Check the deploy" (id: ${plain.id}).`);
    assert.equal(fixture.deleteCalls.length, 2, 'a job without a status line deletes nothing');
    await client.close();
  });

  it('isPinSilent is still accepted from an older caller and changes nothing: it is not stored and the answer does not mention it', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const result = await client.callTool({
      name: 'schedule_create',
      arguments: { name: 'Silent', cron: '0 9 * * *', prompt: 'p', isPinSilent: true },
    });
    assert.notEqual(result.isError, true, firstText(result));
    const record = fixture.armed.find((r) => r.name === 'Silent');
    assert.ok(record);
    assert.ok(!('isPinSilent' in fixture.store.getSchedules()[record.id]), 'the deprecated flag is not persisted');
    assert.equal(firstText(result), `Scheduled "Silent": daily at 09:00; next: ${getExpectedNextStamp(record)}\nid: ${record.id}`);

    const scheduleCreate = (await client.listTools()).tools.find((tool) => tool.name === 'schedule_create');
    const pinSilentProperty = (scheduleCreate?.inputSchema.properties ?? {}).isPinSilent;
    assert.ok(pinSilentProperty && typeof pinSilentProperty === 'object' && 'description' in pinSilentProperty);
    assert.match(String(pinSilentProperty.description), /DEPRECATED, has no effect/);
    await client.close();
  });

  it('the checkCommand input says it runs in the topic\'s folder, so only ABSOLUTE paths are safe — also for a session that has the skills off', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    try {
      const scheduleCreate = (await client.listTools()).tools.find((tool) => tool.name === 'schedule_create');
      const checkCommandProperty = (scheduleCreate?.inputSchema.properties ?? {}).checkCommand;
      assert.ok(checkCommandProperty && typeof checkCommandProperty === 'object' && 'description' in checkCommandProperty);
      assert.match(String(checkCommandProperty.description), /Use ABSOLUTE paths only: it runs in the topic's folder, so a relative path or `~` points elsewhere\./);
    } finally {
      await client.close();
    }
  });

  it('a cron nothing phrases is confirmed by its next run, never by the raw expression; a one-shot by its own time', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const twiceADay = await client.callTool({ name: 'schedule_create', arguments: { name: 'Twice', cron: '0 9,18 * * *', prompt: 'p' } });
    const twiceRecord = fixture.armed.find((r) => r.name === 'Twice');
    assert.ok(twiceRecord);
    assert.equal(firstText(twiceADay), `Scheduled "Twice": next: ${getExpectedNextStamp(twiceRecord)}\nid: ${twiceRecord.id}`);
    assert.doesNotMatch(firstText(twiceADay), /cron|9,18/);

    const irregularCheck = await client.callTool({ name: 'schedule_create', arguments: { name: 'Odd check', cron: '*/40 * * * *', prompt: 'p', checkCommand: 'true' } });
    const checkRecord = fixture.armed.find((r) => r.name === 'Odd check');
    assert.ok(checkRecord);
    assert.equal(firstText(irregularCheck), `Scheduled "Odd check": checks; next: ${getExpectedNextStamp(checkRecord)}\nid: ${checkRecord.id}`, '*/40 does not divide the hour (it fires at :00 and :40): no «every 40m»');
    await client.close();
  });

  it('a job the user asked for carries the mark /sleep keeps it by; one the agent arms for itself is marked `false`, so only a job made before the mark has none', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const onceIso = new Date(Date.now() + 90 * 24 * 60 * 60_000).toISOString();
    const asked = await client.callTool({ name: 'schedule_create', arguments: { name: 'Domain renewal', onceAt: onceIso, prompt: 'Remind the user to renew the domain.', isUserRequested: true } });
    assert.notEqual(asked.isError, true, firstText(asked));
    await client.callTool({ name: 'schedule_create', arguments: { name: 'Resume the e2e run', onceAt: onceIso, prompt: 'p' } });
    const records = Object.values(fixture.store.getSchedules());
    assert.equal(records.find((record) => record.name === 'Domain renewal')?.isUserRequested, true);
    assert.equal(records.find((record) => record.name === 'Resume the e2e run')?.isUserRequested, false);
    const listed = firstText(await client.callTool({ name: 'schedule_list', arguments: {} }));
    assert.match(listed, /Domain renewal \(id: [^)]+\) — once at [^;]+; asked for by the user; next run: /);
    assert.doesNotMatch(listed.split('\n').find((line) => line.includes('Resume the e2e run')) ?? '', /asked for by the user/);
    const scheduleCreate = (await client.listTools()).tools.find((tool) => tool.name === 'schedule_create');
    const markProperty = (scheduleCreate?.inputSchema.properties ?? {}).isUserRequested;
    assert.ok(markProperty && typeof markProperty === 'object' && 'description' in markProperty);
    assert.match(String(markProperty.description), /^true whenever the USER asked for this job .*\/sleep.* keeps such a job/);
    await client.close();
  });

  it('a one-shot is confirmed in the same one-line shape', async () => {
    const token = buildSchedulerMcpToken(secret, { kind: 'thread', threadKey: threadAKey });
    const client = await buildClient(fixture.handle.port, token);
    const onceIso = new Date(Date.now() + 60 * 60_000).toISOString();
    const once = await client.callTool({ name: 'schedule_create', arguments: { name: 'Once', onceAt: onceIso, prompt: 'p' } });
    const onceRecord = fixture.armed.find((r) => r.name === 'Once');
    assert.ok(onceRecord);
    assert.match(firstText(once), new RegExp(`^Scheduled "Once": once at \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}\\nid: ${onceRecord.id}$`));
    await client.close();
  });
});
