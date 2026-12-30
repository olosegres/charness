/**
 * @description The per-topic `/status` report must describe the thread it is asked about, grouped into blocks, with the limits of the
 * account the topic runs on.
 *
 * Load-bearing intent (per `.claude/rules/tests.md`):
 * - the report is `📊 Status`, then blocks one blank line apart, in the order agent → account → workers → topic; a block with no line
 *   is left out (no workers, no account);
 * - the agent block names the state and backend on one line (running since a start time in the instance zone, sleeping, stopped, no
 *   agent) and — a live session only — model · effort, context with its percentage, version; a part the backend cannot report is left
 *   out, never «(unavailable)»;
 * - the account block's usage lines are the ones `/limits` and `/accounts` print (`formatClaudeProfileUsageLines`): the test compares
 *   them with that renderer's own output, so a second wording would fail it; Fable only on an account that has that window;
 * - every account state: never probed (name alone), no figures yet, cannot work (the `/limits` reason, figures hidden, the matching
 *   hint), at its limit / credits used up (`Switch: /limits`), a switch waiting for the turn's end (one `↪` line), OpenCode on ChatGPT,
 *   on another subscription, on an API key, with its accounts unreadable, with no model known;
 * - the model fallback ORDER holds: live adapter value → what the runtime reports it last ran → the persisted pick → nothing, each step
 *   falling through on an EMPTY string too (the Claude tmux backend's `getCurrentModel` is permanently null);
 * - General `/status` still returns its global report BEFORE any per-thread runtime read (asserted against the `bot.ts` source: that
 *   ordering has no runtime seam to drive from a unit test). That a topic with no agent chosen claims no account is a flow's check:
 *   `telegramViewsE2e.test.ts` › «/status names the view; with no agent chosen yet it claims no account».
 *
 * The formatter and the model chain are imported from `utils/threadStatusReport` rather than `bot.ts`: importing the bot module runs its
 * module-scope `parseEnv()`, which exits the process when `TELEGRAM_BOT_TOKEN` is unset.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import {
  formatBindingRowState,
  formatThreadStatusAccountLines,
  getOpenCodeUsageReader,
  getThreadStatusModel,
  getThreadStatusReport,
  type ThreadStatusAccount,
  type ThreadStatusOpenCodeAccount,
  type ThreadStatusReportInput,
} from '../utils/threadStatusReport';
import { formatClaudeProfileUsageLines } from '../utils/claudeProfileUsageLines';
import type { ClaudeProfileUsageView, ClaudeUsageSnapshot } from '../utils/claudeUsage';
import { runWithLocale } from '../i18n';

const zone = 'Asia/Dubai'; // UTC+4 all year
const nowMs = Date.parse('2026-12-13T16:27:00Z'); // 20:27 in Dubai
const hourMs = 3_600_000;
const inHours = (hours: number): string => new Date(nowMs + hours * hourMs).toISOString();
/** The narrow no-break space `formatTokenCount` groups digits with. */
const group = ' ';

function buildUsage(options: { isFable?: boolean; isStale?: boolean; sessionPercent?: number; sessionResetsAt?: string } = {}): ClaudeUsageSnapshot {
  const weekly = inHours(3 * 24 + 4);
  return {
    fetchedAt: inHours(-0.1),
    source: 'api',
    ...(options.isStale ? { isStale: true } : {}),
    buckets: [
      { kind: 'session', percent: options.sessionPercent ?? 37, resetsAt: options.sessionResetsAt ?? inHours(2), scopeModel: null },
      { kind: 'weekly_all', percent: 61, resetsAt: weekly, scopeModel: null },
      ...(options.isFable === false ? [] : [{ kind: 'weekly_scoped' as const, percent: 12, resetsAt: weekly, scopeModel: 'Fable' }]),
    ],
  };
}

function buildView(overrides: Partial<ClaudeProfileUsageView> = {}): ClaudeProfileUsageView {
  return {
    name: 'default', label: 'Main', configDir: null, loggedIn: true, email: 'me@example.com', subscriptionType: 'max',
    usage: buildUsage(), limitedUntil: null, billing: 'subscription', creditExhaustedAt: null, ...overrides,
  };
}

function buildOpenCodeAccount(overrides: Partial<ThreadStatusOpenCodeAccount> = {}): ThreadStatusOpenCodeAccount {
  return {
    kind: 'opencode', name: 'Second', detail: 'OpenAI · ChatGPT plus, second@example.com', isSignedIn: true, usageReader: 'polled',
    usage: { fetchedAt: inHours(-0.1), source: 'api', buckets: [
      { kind: 'session', percent: 8, resetsAt: inHours(4), scopeModel: null },
      { kind: 'weekly_all', percent: 44, resetsAt: inHours(5 * 24), scopeModel: null },
    ] },
    limitedUntil: null, pendingName: null, pendingWork: null, ...overrides,
  };
}

const runningClaudeInput: ThreadStatusReportInput = {
  agentLabel: 'Claude Code (stream)',
  isActive: true,
  isSleeping: false,
  folder: '/home/user/projects/my-app',
  model: 'claude-opus-5-5',
  effort: 'high',
  startedAt: '2026-12-13T15:57:00Z',
  runtime: { version: '2.1.290', model: 'claude-opus-5-5', contextUsedTokens: 84_321, contextWindowTokens: 200_000 },
  account: { kind: 'claude', view: buildView(), pendingName: null },
  workers: { count: 2, watches: [{ name: 'watch builder S2', armedAtMs: nowMs - 35 * 60_000 }, { name: 'reviewer', armedAtMs: nowMs - 65 * 60_000 }] },
  nowMs,
  view: 'Stream only',
  timezone: zone,
  timezoneNow: '20:27 (+04:00)',
};

function renderReport(locale: 'en' | 'ru', input: Partial<ThreadStatusReportInput> = {}): string {
  return runWithLocale(locale, () => getThreadStatusReport({ ...runningClaudeInput, ...input }));
}

function renderAccount(locale: 'en' | 'ru', account: ThreadStatusAccount): string[] {
  return runWithLocale(locale, () => formatThreadStatusAccountLines(account, zone, nowMs));
}

/** The usage lines `/limits` and `/accounts` print for the same source — the one wording `/status` must repeat. */
function renderSharedUsageLines(locale: 'en' | 'ru', source: Parameters<typeof formatClaudeProfileUsageLines>[0]): string[] {
  return runWithLocale(locale, () => formatClaudeProfileUsageLines(source, zone, nowMs));
}

// ── the whole report ──

test('a running Claude topic: the four blocks in order, the account with its limits, the workers, the topic (en)', () => {
  assert.equal(renderReport('en'), [
    '📊 Status',
    '',
    '🟢 Claude Code (stream) · running since 19:57',
    'Model: claude-opus-5-5 · effort: high',
    `Context: 84${group}321 / 200${group}000 tokens (42%)`,
    'Version: 2.1.290',
    '',
    '👤 Account: Main — me@example.com, personal max',
    '    ⏱ 5h 37% 🔄 in 2h · week 61% 🔄 in 3d 4h · Fable 12% 🔄 in 3d 4h',
    '',
    '⏳ Workers running: 2',
    '  · builder S2 — 35 min',
    '  · reviewer — 1 h 5 min',
    '',
    '📁 Folder: /home/user/projects/my-app',
    '👁 View: Stream only',
    '🌍 Timezone: Asia/Dubai — now 20:27 (+04:00)',
  ].join('\n'));
});

test('the same report in Russian', () => {
  assert.equal(renderReport('ru', { view: 'Только поток', timezoneNow: '20:27 (+04:00)', account: { kind: 'claude', view: buildView({ label: 'Основной' }), pendingName: null } }), [
    '📊 Статус',
    '',
    '🟢 Claude Code (stream) · работает с 19:57',
    'Модель: claude-opus-5-5 · усилие: high',
    `Контекст: 84${group}321 / 200${group}000 токенов (42%)`,
    'Версия: 2.1.290',
    '',
    '👤 Аккаунт: Основной — me@example.com, личный max',
    '    ⏱ 5ч 37% 🔄 через 2ч · неделя 61% 🔄 через 3д 4ч · Fable 12% 🔄 через 3д 4ч',
    '',
    '⏳ Работают исполнители: 2',
    '  · builder S2 — 35 мин',
    '  · reviewer — 1 ч 5 мин',
    '',
    '📁 Папка: /home/user/projects/my-app',
    '👁 Вид: Только поток',
    '🌍 Часовой пояс: Asia/Dubai — сейчас 20:27 (+04:00)',
  ].join('\n'));
});

test('a running OpenCode topic on a named ChatGPT login, no workers: the workers block is left out (en, ru)', () => {
  const input: Partial<ThreadStatusReportInput> = {
    agentLabel: 'OpenCode', model: 'openai/gpt-5.5', effort: 'medium', startedAt: '2026-12-13T16:11:00Z', folder: '/home/user/projects/site',
    runtime: { version: '1.17.11', model: 'openai/gpt-5.5', contextUsedTokens: 41_200, contextWindowTokens: 400_000 },
    account: buildOpenCodeAccount(), workers: { count: 0, watches: [] }, view: 'Stream + answers',
  };
  assert.equal(renderReport('en', input), [
    '📊 Status',
    '',
    '🟢 OpenCode · running since 20:11',
    'Model: openai/gpt-5.5 · effort: medium',
    `Context: 41${group}200 / 400${group}000 tokens (10%)`,
    'Version: 1.17.11',
    '',
    '👤 Account: Second — OpenAI · ChatGPT plus, second@example.com',
    '    ⏱ 5h 8% 🔄 in 4h · week 44% 🔄 in 5d',
    '',
    '📁 Folder: /home/user/projects/site',
    '👁 View: Stream + answers',
    '🌍 Timezone: Asia/Dubai — now 20:27 (+04:00)',
  ].join('\n'));
  const ru = renderReport('ru', input);
  assert.match(ru, /^🟢 OpenCode · работает с 20:11$/m);
  assert.match(ru, /^👤 Аккаунт: Second — OpenAI · ChatGPT plus, second@example\.com\n {4}⏱ 5ч 8% 🔄 через 4ч · неделя 44% 🔄 через 5д\n\n📁 Папка: /m);
});

test('a sleeping or stopped topic shows no model, context or version, but keeps its account block', () => {
  const sleeping = renderReport('en', { isActive: false, isSleeping: true, workers: undefined });
  assert.equal(sleeping.split('\n\n')[1], '💤 Claude Code (stream) · sleeping, resumes on the next message');
  assert.match(sleeping, /\n\n👤 Account: Main — /);
  assert.doesNotMatch(sleeping, /Model:|Context:|Version:|running since/);
  const stopped = renderReport('en', { isActive: false, isSleeping: false });
  assert.equal(stopped.split('\n\n')[1], '⚪ Claude Code (stream) · stopped');
  assert.match(stopped, /👤 Account: Main/);
  // Work goes on while the agent rests: a stopped topic still names the workers it watches.
  assert.match(stopped, /\n\n⏳ Workers running: 2\n/);
  assert.equal(renderReport('ru', { isActive: false, isSleeping: true }).split('\n\n')[1], '💤 Claude Code (stream) · спит, продолжится со следующим сообщением');
  assert.equal(renderReport('ru', { isActive: false, isSleeping: false }).split('\n\n')[1], '⚪ Claude Code (stream) · остановлен');
});

test('no agent: its own line and no account block; an unbound topic says to pick a folder with /bind', () => {
  const report = renderReport('en', { agentLabel: null, isActive: false, account: null, workers: undefined, folder: null });
  assert.equal(report, [
    '📊 Status',
    '',
    '⚪ No agent — start /claude or /opencode',
    '',
    '📁 Folder: none — pick one with /bind',
    '👁 View: Stream only',
    '🌍 Timezone: Asia/Dubai — now 20:27 (+04:00)',
  ].join('\n'));
  const ru = renderReport('ru', { agentLabel: null, isActive: false, account: null, workers: undefined, folder: null });
  assert.match(ru, /^⚪ Агента нет — запусти \/claude или \/opencode$/m);
  assert.match(ru, /^📁 Папка: не выбрана — выбери через \/bind$/m);
});

test('the start time reads backwards in the instance zone; a running session with no known start says only «running»', () => {
  assert.match(renderReport('en', { startedAt: '2026-12-10T10:27:00Z' }), /running since Thu 14:27$/m);
  assert.match(renderReport('en', { startedAt: '2026-12-05T10:27:00Z' }), /running since 05\.12 14:27$/m);
  assert.match(renderReport('en', { startedAt: null }), /^🟢 Claude Code \(stream\) · running$/m);
  // The tmux backend's label carries its deprecated words (bot.ts adds them); the renderer keeps the label as it is.
  assert.match(renderReport('en', { agentLabel: 'Claude Code — tmux backend, deprecated' }), /^🟢 Claude Code — tmux backend, deprecated · running since 19:57$/m);
});

test('a part the backend cannot report is left out, never «(unavailable)»', () => {
  const nothing = renderReport('en', { model: null, effort: null, runtime: null });
  assert.equal(nothing.split('\n\n')[1], '🟢 Claude Code (stream) · running since 19:57');
  assert.doesNotMatch(nothing, /unavailable/);
  const usedOnly = renderReport('en', { runtime: { version: null, model: null, contextUsedTokens: 1_200, contextWindowTokens: null } });
  assert.match(usedOnly, new RegExp(`^Context: 1${group}200 tokens$`, 'm'));
  assert.doesNotMatch(usedOnly, /Version:/);
  assert.doesNotMatch(renderReport('en', { runtime: { version: '1.0', model: null, contextUsedTokens: null, contextWindowTokens: 200_000 } }), /Context:/);
  assert.match(renderReport('en', { model: 'sonnet', effort: null }), /^Model: sonnet$/m);
  assert.match(renderReport('en', { model: null, effort: 'xhigh' }), /^Effort: xhigh$/m);
});

test('a running session that keeps the old effort says what the next start will use; the same level says nothing extra', () => {
  assert.match(renderReport('en', { effort: 'xhigh', effortNextStart: 'medium' }), /^Model: claude-opus-5-5 · effort: xhigh \(medium from the next start\)$/m);
  assert.match(renderReport('en', { effort: 'xhigh', effortNextStart: null }), /^Model: claude-opus-5-5 · effort: xhigh$/m);
  assert.match(renderReport('ru', { effort: 'xhigh', effortNextStart: 'medium' }), /^Модель: claude-opus-5-5 · усилие: xhigh \(medium со следующего старта\)$/m);
});

// ── the account block ──

test('the ⏱ line is the very line /limits and /accounts print for the account', () => {
  const view = buildView();
  for (const locale of ['en', 'ru'] as const) {
    const [, ...hanging] = renderAccount(locale, { kind: 'claude', view, pendingName: null });
    assert.deepEqual(hanging, renderSharedUsageLines(locale, view));
  }
});

test('a corporate seat at its limit with stale figures: no Fable word, the limit mark in the instance zone, the switch hint', () => {
  const view = buildView({ label: 'Work', email: 'work@company.com', subscriptionType: 'team', usage: buildUsage({ isFable: false, isStale: true, sessionPercent: 100 }), limitedUntil: inHours(1.5) });
  assert.deepEqual(renderAccount('en', { kind: 'claude', view, pendingName: null }), [
    '👤 Account: Work — work@company.com, corporate team',
    '    ⏱ 5h 100% 🔄 in 2h · week 61% 🔄 in 3d 4h (stale)',
    '    ⛔ at its limit until 21:57',
    '    Switch: /limits',
  ]);
  assert.deepEqual(renderAccount('ru', { kind: 'claude', view, pendingName: null }), [
    '👤 Аккаунт: Work — work@company.com, корпоративный team',
    '    ⏱ 5ч 100% 🔄 через 2ч · неделя 61% 🔄 через 3д 4ч (устарело)',
    '    ⛔ на лимите до 21:57',
    '    Переключить: /limits',
  ]);
});

test('once the limit and its window reset passed, the window reads a bare 0% and the hint is gone', () => {
  const view = buildView({ usage: buildUsage({ sessionPercent: 100, sessionResetsAt: inHours(-0.5) }), limitedUntil: inHours(-0.5) });
  const lines = renderAccount('en', { kind: 'claude', view, pendingName: null });
  assert.match(lines[1], /^ {4}⏱ 5h 0% · week 61%/);
  assert.equal(lines.length, 2, `no limit mark, no hint: ${JSON.stringify(lines)}`);
});

test('an account billed to API credits: the 💳 and 🎁 lines /accounts shows, a pending switch; used up → the switch hint', () => {
  const spend = { totalUsd: 6.51, since: '2026-12-07T10:00:00Z', lastTurnUsd: 0.25, lastTurnAt: inHours(-1) };
  const view = buildView({
    name: 'console', label: 'Console', email: 'ops@example.com', subscriptionType: null, usage: undefined, billing: 'api', apiSpend: spend,
    creditAnchor: { remainingUsd: 67.71, anchoredAt: '2026-12-07T10:00:00Z', grantUsd: 200, expiresOn: '2026-12-31' },
    creditSpend: { usd: 6.51, since: '2026-12-07T10:00:00Z' },
  });
  const lines = renderAccount('en', { kind: 'claude', view, pendingName: 'Main' });
  assert.equal(lines[0], '👤 Account: Console — ops@example.com, 💳 API · pay per use');
  assert.deepEqual(lines.slice(1, -1), renderSharedUsageLines('en', view));
  assert.match(lines[1], /^ {4}💳 \$6\.51 spent since 07\.12 · last turn \$0\.25$/);
  assert.equal(lines.at(-1), "    ↪ Switch pending: Main — applies when the agent's turn ends or at the next start");
  assert.ok(!lines.some((line) => line.includes('/limits')), 'no hint while the credit lasts');
  assert.equal(renderAccount('ru', { kind: 'claude', view, pendingName: 'Основной' }).at(-1), '    ↪ Ожидает переключения: Основной — применится, когда закончится ход агента или при следующем запуске');

  const usedUp = renderAccount('en', { kind: 'claude', view: { ...view, creditAnchor: undefined, creditSpend: undefined, creditExhaustedAt: inHours(-1) }, pendingName: null });
  assert.equal(usedUp.at(-2), '    🎁 API credit probably used up — top it up, then pick the account again');
  assert.equal(usedUp.at(-1), '    Switch: /limits');
  // An API account before its first counted turn has nothing to show — and no «no usage figures» line: it has no windows.
  assert.deepEqual(renderAccount('en', { kind: 'claude', view: { ...view, apiSpend: undefined, creditAnchor: undefined, creditSpend: undefined }, pendingName: null }), [
    '👤 Account: Console — ops@example.com, 💳 API · pay per use',
  ]);
});

test('an account that cannot work says why as /limits does, hides its figures and points at the way out', () => {
  const cases: Array<{ view: Partial<ClaudeProfileUsageView>; en: string[]; ru: string[] }> = [
    {
      view: { loggedIn: false, authRefusal: { reason: 'signedOut', at: inHours(-1) } },
      en: ['👤 Account: Main — 🔑 sign-in expired', '    Sign in again or switch: /limits'],
      ru: ['👤 Аккаунт: Main — 🔑 вход истёк', '    Войти заново или переключить: /limits'],
    },
    { view: { loggedIn: false }, en: ['👤 Account: Main — 🔑 not signed in', '    Sign in again or switch: /limits'], ru: ['👤 Аккаунт: Main — 🔑 вход не выполнен', '    Войти заново или переключить: /limits'] },
    {
      view: { loggedIn: false, authRefusal: { reason: 'rejected', at: inHours(-1) } },
      en: ['👤 Account: Main — 🔑 refused by the API (401/403)', '    Sign in again or switch: /limits'],
      ru: ['👤 Аккаунт: Main — 🔑 отклонён API (401/403)', '    Войти заново или переключить: /limits'],
    },
    {
      view: { loggedIn: false, authRefusal: { reason: 'orgDisabled', at: inHours(-1) } },
      en: ['👤 Account: Main — 🚫 its organization turned it off', '    Switch: /limits'],
      ru: ['👤 Аккаунт: Main — 🚫 организация его отключила', '    Переключить: /limits'],
    },
  ];
  for (const { view, en, ru } of cases) {
    assert.deepEqual(renderAccount('en', { kind: 'claude', view: buildView(view), pendingName: null }), en);
    assert.deepEqual(renderAccount('ru', { kind: 'claude', view: buildView(view), pendingName: null }), ru);
  }
});

test('a never-probed account shows its name alone; a subscription with no figures yet says so', () => {
  assert.deepEqual(renderAccount('en', { kind: 'claude', view: buildView({ loggedIn: undefined, email: null, subscriptionType: null, usage: undefined }), pendingName: null }), [
    '👤 Account: Main',
    '    ⏱ no usage figures yet',
  ]);
  assert.deepEqual(renderAccount('ru', { kind: 'claude', view: buildView({ label: 'Personal', subscriptionType: 'pro', usage: undefined }), pendingName: null }), [
    '👤 Аккаунт: Personal — me@example.com, личный pro',
    '    ⏱ данных об использовании пока нет',
  ]);
  // A never-polled account at its limit still says it has no figures, then the mark and the hint.
  assert.deepEqual(renderAccount('en', { kind: 'claude', view: buildView({ usage: undefined, limitedUntil: inHours(1) }), pendingName: null }).slice(1), [
    '    ⛔ at its limit until 21:27',
    '    Switch: /limits',
  ]);
});

test('OpenCode accounts: ChatGPT at its limit with a move waiting, another subscription, an API key, unreadable accounts, no model known', () => {
  const limited = buildOpenCodeAccount({
    usage: { fetchedAt: inHours(-0.1), source: 'api', buckets: [{ kind: 'session', percent: 100, resetsAt: inHours(1), scopeModel: null }, { kind: 'weekly_all', percent: 44, resetsAt: inHours(5 * 24), scopeModel: null }] },
    limitedUntil: inHours(1.05), pendingName: 'Third',
  });
  assert.deepEqual(renderAccount('en', limited), [
    '👤 Account: Second — OpenAI · ChatGPT plus, second@example.com',
    '    ⏱ 5h 100% 🔄 in 1h · week 44% 🔄 in 5d',
    '    ⛔ at its limit until 21:30',
    '    ↪ Switches to «Third» when the current turn ends.',
    '    Switch: /limits',
  ]);
  assert.equal(renderAccount('en', { ...limited, pendingWork: '«npm run dev»' }).at(-2), '    ↪ Switches to «Third» when this ends: «npm run dev».');
  assert.deepEqual(renderAccount('ru', limited).slice(2), ['    ⛔ на лимите до 21:30', '    ↪ Переключится на «Third», когда закончится текущий ход.', '    Переключить: /limits']);
  assert.deepEqual(renderAccount('en', buildOpenCodeAccount({ usage: undefined })).slice(1), ['    ⏱ no usage figures yet']);

  const copilot = buildOpenCodeAccount({ name: 'Copilot', detail: 'GitHub Copilot · subscription', usageReader: 'notRead', usage: undefined });
  assert.deepEqual(renderAccount('en', copilot), ['👤 Account: Copilot — GitHub Copilot · subscription', "    ⏱ the bot does not read this provider's limits"]);
  assert.deepEqual(renderAccount('ru', copilot).slice(1), ['    ⏱ лимиты этого провайдера бот не читает']);

  const apiKey = buildOpenCodeAccount({ name: 'Team', detail: 'OpenRouter · API key', usageReader: 'none', usage: undefined });
  assert.deepEqual(renderAccount('en', apiKey), ['👤 Account: Team — OpenRouter · API key']);
  assert.deepEqual(renderAccount('en', { ...apiKey, limitedUntil: inHours(1) }), ['👤 Account: Team — OpenRouter · API key', '    ⛔ at its limit until 21:27', '    Switch: /limits']);

  assert.deepEqual(renderAccount('en', buildOpenCodeAccount({ detail: null })).slice(0, 1), ['👤 Account: Second']);
  assert.deepEqual(renderAccount('en', buildOpenCodeAccount({ detail: 'OpenAI · 🔑 not signed in', isSignedIn: false })), [
    '👤 Account: Second — OpenAI · 🔑 not signed in',
    '    Sign in again or switch: /limits',
  ]);

  assert.deepEqual(renderAccount('en', { kind: 'unknown' }), ['👤 Account: not known — OpenCode uses its default model']);
  assert.deepEqual(renderAccount('ru', { kind: 'unknown' }), ['👤 Аккаунт: неизвестен — OpenCode работает на модели по умолчанию']);
});

test('only a ChatGPT subscription has its windows read; another subscription is «not read»; keys and free providers have none', () => {
  assert.equal(getOpenCodeUsageReader({ provider: 'openai', authKind: 'subscription' }), 'polled');
  assert.equal(getOpenCodeUsageReader({ provider: 'github-copilot', authKind: 'subscription' }), 'notRead');
  assert.equal(getOpenCodeUsageReader({ provider: 'openai', authKind: 'apiKey' }), 'none');
  assert.equal(getOpenCodeUsageReader({ provider: 'opencode', authKind: null }), 'none');
});

// ── the model chain ──

test('the live adapter model wins over both fallbacks', () => {
  assert.equal(getThreadStatusModel({ adapterModel: 'anthropic/live-pick', runtimeModel: 'anthropic/last-run', persistedModel: 'anthropic/persisted' }), 'anthropic/live-pick');
});

test('the runtime report answers when the adapter cannot name the model', () => {
  // The Claude tmux backend keeps its model inside the TUI, so `getCurrentModel` is permanently null there and the runtime report is its
  // ONLY model source — this case is the whole reason the chain has a middle step.
  assert.equal(getThreadStatusModel({ adapterModel: null, runtimeModel: 'claude-opus-4-5-20251101', persistedModel: 'claude-persisted' }), 'claude-opus-4-5-20251101');
});

test('an empty adapter answer counts as "no model", not as a winning value', () => {
  // An adapter that returns '' knows no model either. Under `??` that empty string beat the runtime report and `/status` rendered a blank model row.
  assert.equal(getThreadStatusModel({ adapterModel: '', runtimeModel: 'claude-opus-4-5-20251101', persistedModel: 'claude-persisted' }), 'claude-opus-4-5-20251101');
  assert.equal(getThreadStatusModel({ adapterModel: '', runtimeModel: '', persistedModel: 'anthropic/persisted' }), 'anthropic/persisted');
  assert.equal(getThreadStatusModel({ adapterModel: '', runtimeModel: '', persistedModel: '' }), null);
});

test('the persisted pick answers only when neither live source knows the model; nothing known stays null', () => {
  assert.equal(getThreadStatusModel({ adapterModel: null, runtimeModel: null, persistedModel: 'anthropic/persisted' }), 'anthropic/persisted');
  assert.equal(getThreadStatusModel({ adapterModel: null, runtimeModel: null, persistedModel: null }), null);
});

// ── the wiring in bot.ts ──

function readBotSlice(startMarker: string, endMarker: string): string {
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');
  const start = botSource.indexOf(startMarker);
  assert.ok(start >= 0, `${startMarker} not found in bot.ts`);
  return botSource.slice(start, botSource.indexOf(endMarker, start));
}

test('General /status returns its global report before thread runtime metadata or usage is read', () => {
  const statusCommand = readBotSlice("command('status'", '\nfunction getLanguageCommandArg');
  const globalReturnIndex = statusCommand.indexOf('    return;');
  assert.ok(globalReturnIndex >= 0, 'General /status must return after its global-only report');
  for (const read of ['const adapter = getThreadAdapter(key);', 'adapter.getRuntimeInfo', 'refreshUsageWithinBudget']) {
    assert.ok(statusCommand.indexOf(read) > globalReturnIndex, `${read} must come only after the General return`);
  }
});

test('a General /status or /list row says its state in ONE language: the state word with the workers badge, closed included', () => {
  const sleepingWithWorkers = { isClosed: false, isActive: false, workerCount: 1 };
  assert.equal(runWithLocale('en', () => formatBindingRowState(sleepingWithWorkers)), '⚪ stopped · ⏳ workers: 1');
  assert.equal(runWithLocale('ru', () => formatBindingRowState(sleepingWithWorkers)), '⚪ остановлен · ⏳ исполнители: 1');
  assert.equal(runWithLocale('ru', () => formatBindingRowState({ isClosed: false, isActive: true, workerCount: 0 })), '🟢 работает');
  assert.equal(runWithLocale('ru', () => formatBindingRowState({ isClosed: true, isActive: true, workerCount: 2 })), '🔒 закрыт');
});

test('a Claude account a setting of the machine signs in instead of: /status says which one, under its figures and with no indent: a long line would lose it where it wraps', () => {
  const lines = renderAccount('en', { kind: 'claude', view: buildView(), machineSignIn: { variable: 'ANTHROPIC_AUTH_TOKEN', filePath: null }, pendingName: null });
  const plainLines = renderAccount('en', { kind: 'claude', view: buildView(), pendingName: null });
  assert.equal(lines.at(-1), "⚠️ This machine sets ANTHROPIC_AUTH_TOKEN: Claude runs on it, not on this account's sign-in.");
  assert.deepEqual(lines.slice(0, -1), plainLines, 'the rest is unchanged');

  // At a limit too: what belongs to the account stays together above the note, the way out included.
  const limited = buildView({ limitedUntil: new Date(nowMs + 3_600_000).toISOString() });
  const limitedLines = renderAccount('en', { kind: 'claude', view: limited, machineSignIn: { variable: 'ANTHROPIC_AUTH_TOKEN', filePath: null }, pendingName: 'work' });
  assert.deepEqual(limitedLines.slice(0, -1), renderAccount('en', { kind: 'claude', view: limited, pendingName: 'work' }));
  assert.equal(limitedLines.at(-2), '    Switch: /limits');
});
