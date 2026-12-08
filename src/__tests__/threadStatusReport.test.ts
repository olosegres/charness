/**
 * @description The per-topic `/status` report must describe the thread it is
 * asked about — including WHICH model the live session actually runs.
 *
 * Load-bearing intent (per `.claude/rules/tests.md`):
 * - a stopped session renders no session-only rows (model / effort / started /
 *   runtime), while the bound working directory still shows;
 * - a live session renders every observed runtime row, and unavailable runtime
 *   data degrades to the localised "unknown" marker instead of blanking or
 *   throwing;
 * - the model fallback ORDER holds: live adapter value → what the runtime
 *   reports it last ran → the persisted pick → nothing. The middle step exists
 *   only for the Claude tmux backend, whose `getCurrentModel` is permanently
 *   null because the model lives inside the TUI — dropping it blanks the model
 *   row for that whole backend;
 * - every step of that chain treats an EMPTY STRING as "source knows nothing"
 *   and falls through: with `??` an empty adapter answer won over a real
 *   runtime-reported model and `/status` rendered a blank model row;
 * - the `Account:` row names the Claude profile like an `/accounts` row (name +
 *   email when probed, "not signed in" once a probe said so — a signed-out record
 *   may keep its old email — the name alone when never probed) and marks it with
 *   the `/accounts` limit wording only while its limit mark lies in the future; a
 *   deferred switch adds a second row for the pick (marked the same way), and a
 *   stopped topic still names the profile its next start uses. An OpenCode topic
 *   gets no row: its `provider/model` label already names the provider;
 * - General `/status` still returns its global report BEFORE any per-thread
 *   runtime read (asserted against the `bot.ts` source: that ordering has no
 *   runtime seam to drive from a unit test).
 *
 * The formatter and the model chain are imported from `utils/threadStatusReport`
 * rather than `bot.ts`: importing the bot module runs its module-scope
 * `parseEnv()`, which exits the process when `TELEGRAM_BOT_TOKEN` is unset.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  getThreadStatusModel,
  formatBindingRowState,
  getThreadStatusReport,
  type ThreadStatusAccount,
  type ThreadStatusReportInput,
} from '../utils/threadStatusReport';
import { runWithLocale } from '../i18n';

test('a sleeping thread (no process, session kept) says so instead of "stopped" (L3)', () => {
  const base = {
    agentLine: 'Claude Code (stream) (claude-json-stream)',
    subdir: 'project',
    isActive: false,
    isSleeping: false,
    workDir: '/work/project',
    model: null,
    effort: null,
    startedAt: null,
    runtime: null,
    view: 'default',
    timezone: 'UTC',
    timezoneNow: '12:00',
  };
  const sleeping = runWithLocale('en', () => getThreadStatusReport({ ...base, isSleeping: true }));
  assert.match(sleeping, /Session: sleeping — resumes on the next message/);
  const stopped = runWithLocale('en', () => getThreadStatusReport({ ...base, isSleeping: false }));
  assert.match(stopped, /Session: stopped/);
});

test('inactive thread status omits live session metadata', () => {
  const report = runWithLocale('en', () => getThreadStatusReport({
    agentLine: 'OpenCode (opencode)',
    subdir: 'project',
    isActive: false,
    isSleeping: false,
    workDir: '/work/project',
    model: 'openai/gpt-test',
    effort: 'xhigh',
    startedAt: '2026-08-21T10:00:00Z',
    runtime: { version: '1.0.0', model: 'openai/gpt-test', contextUsedTokens: 10, contextWindowTokens: 100 },
    view: 'Answers only',
    timezone: 'Europe/Moscow',
    timezoneNow: '18:42 (+03:00)',
  }));

  assert.match(report, /Session: stopped/);
  assert.match(report, /Working directory: \/work\/project/);
  // The timezone is instance-wide, not a session property: it must survive the
  // stopped-session early return, because the thread's SCHEDULES still fire on
  // that clock while no agent is running.
  assert.match(report, /🌍 Timezone: Europe\/Moscow — now 18:42 \(\+03:00\)/);
  // The view is a topic property (S6): it is named while no agent runs.
  assert.match(report, /View: Answers only/);
  assert.doesNotMatch(report, /Model:|Effort:|Started:|Runtime version:|Context:/);
});

test('active thread status renders the observed runtime details', () => {
  const report = runWithLocale('en', () => getThreadStatusReport({
    agentLine: 'OpenCode (opencode)',
    subdir: 'project',
    isActive: true,
    isSleeping: false,
    workDir: '/work/project',
    model: 'openai/gpt-test',
    effort: 'xhigh',
    startedAt: '2026-08-21T10:00:00Z',
    runtime: { version: '1.0.0', model: 'openai/gpt-test', contextUsedTokens: 10, contextWindowTokens: 100 },
    view: 'Answers only',
    timezone: 'Europe/Moscow',
    timezoneNow: '18:42 (+03:00)',
  }));

  assert.match(report, /Session: running/);
  assert.match(report, /🌍 Timezone: Europe\/Moscow — now 18:42 \(\+03:00\)/);
  assert.match(report, /Model: openai\/gpt-test/);
  assert.match(report, /Effort: xhigh/);
  assert.match(report, /Started: 2026-08-21T10:00:00Z/);
  assert.match(report, /Runtime version: 1\.0\.0/);
  assert.match(report, /Context: 10 \/ 100 tokens/);
});

test('a running session that keeps the old effort says what the next start will use; the same level says nothing extra', () => {
  const input = {
    agentLine: 'Claude (claude)',
    subdir: 'project',
    isActive: true,
    isSleeping: false,
    workDir: '/work/project',
    model: 'sonnet',
    effort: 'xhigh',
    startedAt: '2026-08-21T10:00:00Z',
    runtime: null,
    view: 'default',
    timezone: 'UTC',
    timezoneNow: '12:00',
  };
  const diverged = runWithLocale('en', () => getThreadStatusReport({ ...input, effortNextStart: 'medium' }));
  assert.match(diverged, /^Effort: xhigh \(medium from the next start\)$/m);
  const same = runWithLocale('en', () => getThreadStatusReport({ ...input, effortNextStart: null }));
  assert.match(same, /^Effort: xhigh$/m);
});

test('unavailable runtime and workdir details render safely', () => {
  const report = runWithLocale('en', () => getThreadStatusReport({
    agentLine: 'Claude (claude)',
    subdir: 'project',
    isActive: true,
    isSleeping: false,
    workDir: '(unavailable)',
    model: null,
    effort: null,
    startedAt: null,
    runtime: null,
    view: 'Stream only',
    timezone: 'Europe/Moscow',
    timezoneNow: '18:42 (+03:00)',
  }));

  assert.match(report, /Working directory: \(unavailable\)/);
  assert.match(report, /Runtime version: \(unavailable\)/);
  assert.match(report, /Context: \(unavailable\) \/ \(unavailable\) tokens/);
});

test('active sessions without runtime support render unavailable runtime details', () => {
  const report = runWithLocale('en', () => getThreadStatusReport({
    agentLine: 'Terminal (terminal)',
    subdir: 'project',
    isActive: true,
    isSleeping: false,
    workDir: '/work/project',
    model: null,
    effort: null,
    startedAt: null,
    runtime: null,
    view: 'Stream only',
    timezone: 'Europe/Moscow',
    timezoneNow: '18:42 (+03:00)',
  }));

  assert.match(report, /Runtime version: \(unavailable\)/);
  assert.match(report, /Context: \(unavailable\) \/ \(unavailable\) tokens/);
});

test('the live adapter model wins over both fallbacks', () => {
  assert.equal(
    getThreadStatusModel({
      adapterModel: 'anthropic/live-pick',
      runtimeModel: 'anthropic/last-run',
      persistedModel: 'anthropic/persisted',
    }),
    'anthropic/live-pick',
  );
});

test('the runtime report answers when the adapter cannot name the model', () => {
  // The Claude tmux backend keeps its model inside the TUI, so `getCurrentModel`
  // is permanently null there and the runtime report is its ONLY model source —
  // this case is the whole reason the chain has a middle step.
  assert.equal(
    getThreadStatusModel({
      adapterModel: null,
      runtimeModel: 'claude-opus-4-5-20251101',
      persistedModel: 'claude-persisted',
    }),
    'claude-opus-4-5-20251101',
  );
});

test('an empty adapter answer counts as "no model", not as a winning value', () => {
  // An adapter that returns '' knows no model either. Under `??` that empty
  // string beat the runtime report and `/status` rendered a blank model row.
  assert.equal(
    getThreadStatusModel({
      adapterModel: '',
      runtimeModel: 'claude-opus-4-5-20251101',
      persistedModel: 'claude-persisted',
    }),
    'claude-opus-4-5-20251101',
  );
  assert.equal(
    getThreadStatusModel({ adapterModel: '', runtimeModel: '', persistedModel: 'anthropic/persisted' }),
    'anthropic/persisted',
  );
  assert.equal(getThreadStatusModel({ adapterModel: '', runtimeModel: '', persistedModel: '' }), null);
});

test('the persisted pick answers only when neither live source knows the model', () => {
  assert.equal(
    getThreadStatusModel({ adapterModel: null, runtimeModel: null, persistedModel: 'anthropic/persisted' }),
    'anthropic/persisted',
  );
});

test('an entirely unknown model stays null instead of inventing a label', () => {
  assert.equal(getThreadStatusModel({ adapterModel: null, runtimeModel: null, persistedModel: null }), null);
});

test('General /status returns its global report before thread runtime metadata is read', () => {
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  const statusCommandStart = botSource.indexOf("command('status'");
  const statusCommandEnd = botSource.indexOf('\nfunction getLanguageCommandArg', statusCommandStart);
  const statusCommand = botSource.slice(statusCommandStart, statusCommandEnd);
  const globalReturnIndex = statusCommand.indexOf('    return;');
  const adapterLookupIndex = statusCommand.indexOf('  const adapter = getThreadAdapter(key);');
  const runtimeLookupIndex = statusCommand.indexOf('adapter.getRuntimeInfo');

  assert.ok(globalReturnIndex >= 0, 'General /status must return after its global-only report');
  assert.ok(adapterLookupIndex > globalReturnIndex, 'thread adapter access must happen only after the General return');
  assert.ok(runtimeLookupIndex > globalReturnIndex, 'General /status must not fetch runtime metadata');
});

// ── the account row ──

const accountNowMs = Date.parse('2026-10-14T12:00:00Z');

const accountReportBase: ThreadStatusReportInput = {
  agentLine: 'Claude Code (stream) (claude-json-stream)',
  subdir: 'project',
  isActive: true,
  isSleeping: false,
  workDir: '/work/project',
  model: 'claude-opus-4-5',
  effort: null,
  startedAt: null,
  runtime: null,
  view: 'default',
  timezone: 'UTC',
  timezoneNow: '12:00',
};

function buildClaudeAccount(overrides: Partial<ThreadStatusAccount> = {}): ThreadStatusAccount {
  return {
    current: { name: 'personal', email: 'me@example.com', loggedIn: true, limitedUntil: null },
    pending: null,
    nowMs: accountNowMs,
    ...overrides,
  };
}

function renderReport(locale: 'en' | 'ru', input: Partial<ThreadStatusReportInput>): string {
  return runWithLocale(locale, () => getThreadStatusReport({ ...accountReportBase, ...input }));
}

test('a Claude topic names its account profile with the email, right under the header', () => {
  const report = renderReport('en', { account: buildClaudeAccount() });
  assert.match(report, /^Status:\n\nAgent: .*\nFolder: project\nSession: running\nAccount: personal · me@example\.com\nWorking directory: /);
  assert.doesNotMatch(report, /at its limit|Switch pending/);
});

test('an account whose email was never probed is named alone', () => {
  const report = renderReport('en', { account: buildClaudeAccount({ current: { name: 'default', email: null, loggedIn: undefined, limitedUntil: null } }) });
  assert.match(report, /^Account: default$/m);
});

test('an account is named by its display name (`label`) when the bot gives one, on the pending row too and in the spend line of an API account', () => {
  const report = renderReport('en', {
    account: buildClaudeAccount({
      current: { name: 'default', label: 'Main', email: 'me@example.com', loggedIn: true, limitedUntil: null },
      pending: { name: 'work', label: 'Alex.Example@work', email: 'you@example.com', loggedIn: true, limitedUntil: null },
    }),
  });
  assert.match(report, /^Account: Main · me@example\.com\nSwitch pending: Alex\.Example@work · you@example\.com — applies when/m);
  const api = renderReport('en', {
    account: buildClaudeAccount({ current: { name: 'console', label: 'Console (team)', email: null, loggedIn: true, limitedUntil: null, billing: 'api', apiSpend: { totalUsd: 1.5, since: '2026-10-14T08:00:00Z', lastTurnUsd: 0.5, lastTurnAt: '2026-10-14T09:00:00Z' } } }),
  });
  assert.match(api, /^💳 API spend on Console \(team\): /m);
});

test('a sleeping topic whose agent watches running workers names them under the header: shown name and how long ago each was armed', () => {
  const nowMs = Date.parse('2026-10-14T12:00:00Z');
  const workers = {
    count: 2,
    watches: [
      { name: 'watch builder S2', armedAtMs: nowMs - 80 * 60 * 1000 },
      { name: 'reviewer', armedAtMs: nowMs - 12 * 60 * 1000 },
    ],
  };
  const report = renderReport('en', { isActive: false, isSleeping: true, workers, nowMs });
  assert.match(report, /Session: sleeping — resumes on the next message\nWorkers running: 2\n {2}· builder S2 — 1 h 20 min\n {2}· reviewer — 12 min\n/);
  assert.match(renderReport('ru', { isActive: false, isSleeping: true, workers, nowMs }), /^Работают исполнители: 2$/m);
  assert.doesNotMatch(renderReport('en', { isActive: false, workers: { count: 0, watches: [] }, nowMs }), /Workers/);
});

test('a stopped Claude topic still names the profile its next start uses', () => {
  const report = renderReport('en', { isActive: false, account: buildClaudeAccount() });
  assert.match(report, /Session: stopped/);
  assert.match(report, /^Account: personal · me@example\.com$/m);
  assert.doesNotMatch(report, /Model:/);
});

test('an account at its limit carries the /accounts mark with the reset in the instance zone', () => {
  const report = renderReport('en', {
    account: buildClaudeAccount({ current: { name: 'personal', email: 'me@example.com', loggedIn: true, limitedUntil: '2026-10-14T18:00:00Z' } }),
  });
  assert.match(report, /^Account: personal · me@example\.com · ⛔ at its limit until 18:00$/m);
});

test('a limit mark that already passed is not shown', () => {
  const report = renderReport('en', {
    account: buildClaudeAccount({ current: { name: 'personal', email: 'me@example.com', loggedIn: true, limitedUntil: '2026-10-14T11:59:00Z' } }),
  });
  assert.match(report, /^Account: personal · me@example\.com$/m);
  assert.doesNotMatch(report, /⛔/);
});

test('a deferred switch shows the live account and names the pending pick on its own row', () => {
  const report = renderReport('en', {
    account: buildClaudeAccount({
      current: { name: 'personal', email: 'me@example.com', loggedIn: true, limitedUntil: '2026-10-14T18:00:00Z' },
      pending: { name: 'work', email: 'you@example.com', loggedIn: true, limitedUntil: null },
    }),
  });
  assert.match(report, /^Account: personal · me@example\.com · ⛔ at its limit until 18:00\nSwitch pending: work · you@example\.com — applies when/m);
});

test('a pending pick that is itself at its limit carries the same mark', () => {
  const report = renderReport('en', {
    account: buildClaudeAccount({ pending: { name: 'work', email: 'you@example.com', loggedIn: true, limitedUntil: '2026-10-14T18:00:00Z' } }),
  });
  assert.match(report, /^Account: personal · me@example\.com\nSwitch pending: work · you@example\.com · ⛔ at its limit until 18:00 — /m);
});

test('a signed-out profile says so like /accounts instead of the email its record still keeps', () => {
  const report = renderReport('en', { account: buildClaudeAccount({ current: { name: 'personal', email: 'me@example.com', loggedIn: false, limitedUntil: null } }) });
  assert.match(report, /^Account: personal · not signed in$/m);
  assert.doesNotMatch(report, /me@example\.com/);
});

test('a topic without an account renders no account row', () => {
  assert.doesNotMatch(renderReport('en', {}), /Account:/);
  assert.doesNotMatch(renderReport('en', { account: null }), /Account:/);
});

test('the account row is localised', () => {
  const report = renderReport('ru', {
    account: buildClaudeAccount({
      current: { name: 'personal', email: 'me@example.com', loggedIn: true, limitedUntil: '2026-10-14T18:00:00Z' },
      pending: { name: 'work', email: null, loggedIn: undefined, limitedUntil: null },
    }),
  });
  assert.match(report, /^Аккаунт: personal · me@example\.com · ⛔ на лимите до 18:00$/m);
  assert.match(report, /^Ожидает переключения: work — /m);
});

test('/status resolves an account only for a topic whose agent is Claude', () => {
  // `getThreadAdapter` falls back to the Claude backend for a topic with NO agent chosen, so the Claude branch
  // must be gated on the raw adapter name — otherwise a fresh topic would claim an account it never runs on.
  // An OpenCode topic has no account row: the model label already names its provider.
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  const statusCommandStart = botSource.indexOf("command('status'");
  const statusCommand = botSource.slice(statusCommandStart, botSource.indexOf('\nfunction getLanguageCommandArg', statusCommandStart));
  assert.match(statusCommand, /adapterName\s*&&\s*checkIsClaudeProfileBackend\(key\)/);
  assert.doesNotMatch(statusCommand, /openCodeAdapterName/);
});

test('a General /status or /list row says its state in ONE language: the state word with the workers badge, closed included', () => {
  const sleepingWithWorkers = { isClosed: false, isActive: false, workerCount: 1 };
  assert.equal(runWithLocale('en', () => formatBindingRowState(sleepingWithWorkers)), '⚪ stopped · ⏳ workers: 1');
  assert.equal(runWithLocale('ru', () => formatBindingRowState(sleepingWithWorkers)), '⚪ остановлен · ⏳ исполнители: 1');
  assert.equal(runWithLocale('ru', () => formatBindingRowState({ isClosed: false, isActive: true, workerCount: 0 })), '🟢 работает');
  assert.equal(runWithLocale('ru', () => formatBindingRowState({ isClosed: true, isActive: true, workerCount: 2 })), '🔒 закрыт');
});
