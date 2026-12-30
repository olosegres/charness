/**
 * @description What the `claude_profiles` tool answers an agent (`utils/claudeProfilesAnswer.ts`): the short text by default (the
 * verdict, one line per Claude account, one line per signed-in OpenCode account with only what its launch adds to the shared
 * environment — no email, no empty field), the whole report on `verbose`, and the repeat: the picture's fingerprint ignores small moves
 * and the clock, and the memo answers «as in your call N min ago» only for the same conversation, the same picture, within the hour,
 * and never after the conversation lost its context — `bot.ts` (which a test cannot import) is read for that wiring. The answer over the
 * real MCP server: `schedulerMcp.test.ts` › claude_profiles.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  buildClaudeProfilesAnswerFingerprint,
  claudeProfilesRepeatWindowMs,
  createClaudeProfilesAnswerMemo,
  formatClaudeProfilesAnswer,
  formatClaudeProfilesRepeatAnswer,
  formatClaudeProfilesVerboseAnswer,
  buildClaudeProfilesVerdict,
} from '../utils/claudeProfilesAnswer';
import type { ClaudeProfileReportEntry, ClaudeProfilesReport } from '../utils/claudeUsage';
import type { OpenCodeWorkerAccount } from '../utils/openCodeProfiles';

const nowMs = Date.parse('2026-12-15T08:50:00.000Z');
const minuteMs = 60_000;

/** A report entry with every field empty; a test names what differs. */
function createEntry(fields: Partial<ClaudeProfileReportEntry> & Pick<ClaudeProfileReportEntry, 'name'>): ClaudeProfileReportEntry {
  return {
    label: fields.name, configDir: `/home/user/.charness/claude-profiles/${fields.name}`, email: 'someone@example.com', kind: 'personal',
    subscriptionType: 'max', billing: 'subscription', loggedIn: true, authRefusal: null, buckets: [], usageFetchedAt: '2026-12-15T08:45:00.000Z',
    isUsageStale: false, limitedUntil: null, creditExhaustedAt: null, spentUsd: null, remainingEstimateUsd: null, expiresOn: null,
    probablyUsedUp: false, renewedAt: null, isEligible: true, chainExclusion: null, headroomPercent: null, isRecommended: false,
    ...fields,
  };
}

function createOpenCodeAccount(fields: Partial<OpenCodeWorkerAccount> & Pick<OpenCodeWorkerAccount, 'id' | 'provider'>): OpenCodeWorkerAccount {
  return {
    label: fields.provider, isDefault: fields.id === 'default', loggedIn: true, authKind: null,
    env: { XDG_DATA_HOME: '/home/user/.local/share' }, unsetEnv: [`${fields.provider.toUpperCase()}_API_KEY`, 'OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'], usage: null,
    ...fields,
  };
}

/** The shape of a real manager's answer (2026-12-15): an API account picked, a subscription near its weekly cap, a limited one, a used-up API account, five OpenCode logins. */
function createReport(): ClaudeProfilesReport {
  return {
    model: 'opus',
    relevantBuckets: ['session', 'weekly_all'],
    recommended: 'console',
    pickReason: 'apiCreditFirst',
    nextAvailable: null,
    launchOrder: ['console', 'default'],
    profiles: [
      createEntry({
        name: 'default', label: 'Main', configDir: null, headroomPercent: 1,
        buckets: [
          { kind: 'weekly_all', percent: 99, resetsAt: '2026-12-19T20:59:59.530Z', scopeModel: null },
          { kind: 'weekly_scoped', percent: 0, resetsAt: '2026-12-19T21:00:00.000Z', scopeModel: 'Fable' },
        ],
      }),
      createEntry({
        name: 'team', isEligible: false, isUsageStale: true, limitedUntil: '2026-12-15T15:00:00.000Z', headroomPercent: 0,
        buckets: [{ kind: 'weekly_all', percent: 100, resetsAt: '2026-12-15T15:00:00.129Z', scopeModel: null }],
      }),
      createEntry({
        name: 'oldconsole', kind: 'unknown', subscriptionType: null, billing: 'api', isEligible: false, usageFetchedAt: null,
        creditExhaustedAt: '2026-11-07T18:00:37.072Z', spentUsd: 26.72, remainingEstimateUsd: 0, expiresOn: '2026-11-15', probablyUsedUp: true,
      }),
      createEntry({ name: 'console', kind: 'unknown', subscriptionType: null, billing: 'api', usageFetchedAt: null, spentUsd: 2.28, renewedAt: '2026-12-15T08:07:28.058Z', isRecommended: true }),
    ],
    openCodeAccounts: [
      createOpenCodeAccount({
        id: 'default', provider: 'openai', authKind: 'subscription', email: 'chatgpt@example.com', plan: 'team',
        usage: { fetchedAt: '2026-12-15T08:45:22.631Z', source: 'api', buckets: [
          { kind: 'session', percent: 1, resetsAt: '2026-12-15T12:20:27.000Z', scopeModel: null },
          { kind: 'weekly_all', percent: 98, resetsAt: '2026-12-19T04:45:43.000Z', scopeModel: null },
        ] },
      }),
      createOpenCodeAccount({ id: 'default', provider: 'opencode' }),
      // A Claude subscription signed in to OpenCode: no ChatGPT, and no windows are read for it.
      createOpenCodeAccount({ id: 'default', provider: 'anthropic', authKind: 'subscription' }),
      // A store login that lives on its environment variable keeps it: nothing of its own to unset.
      createOpenCodeAccount({ id: 'default', provider: 'gitlab', authKind: 'apiKey', unsetEnv: ['OPENCODE_AUTH_CONTENT', 'OPENCODE_DB'] }),
      createOpenCodeAccount({
        id: 'second', label: 'Second', provider: 'openai', authKind: 'subscription', plan: 'plus', email: 'second@example.com',
        env: { XDG_DATA_HOME: '/home/user/.charness/opencode-profiles/second' },
        usage: { fetchedAt: '2026-12-15T08:45:22.529Z', source: 'api', buckets: [{ kind: 'weekly_all', percent: 98, resetsAt: '2026-12-19T05:30:32.000Z', scopeModel: null }] },
      }),
      createOpenCodeAccount({ id: 'third', provider: 'openai', loggedIn: false, env: { XDG_DATA_HOME: '/home/user/.charness/opencode-profiles/third' } }),
    ],
  };
}

describe('the short claude_profiles answer', () => {
  it('the verdict first, one line per Claude account, one per signed-in OpenCode account with what its launch adds — no email, no empty field', () => {
    const answer = formatClaudeProfilesAnswer(createReport(), null, nowMs);
    assert.equal(answer, [
      'recommended: console → CLAUDE_CONFIG_DIR=/home/user/.charness/claude-profiles/console (API credit first, as the /limits list allows)',
      'Claude accounts (✓ next process, • usable, ✗ not; record the id, tell the user the «name»):',
      '• default «Main»: max · 5h — · week 99% 🔄 in 4d 12h · Fable 0% 🔄 in 4d 12h',
      '✗ team: limited until 2026-12-15T15:00:00.000Z · max · 5h — · week 100% 🔄 in 6h (stale)',
      '✗ oldconsole: credit used up · API credit ≈ $0.00 left · expires 2026-11-15',
      '✓ console: API credit',
      'OpenCode accounts (choose by provider, --model <provider>/<model>; launch AND resume with XDG_DATA_HOME=/home/user/.local/share unless the line names its own, OPENCODE_AUTH_CONTENT OPENCODE_DB and the line\'s own unset variables removed):',
      '• default/openai: ChatGPT team · 5h 1% 🔄 in 4h · week 98% 🔄 in 3d 20h · unset OPENAI_API_KEY',
      '• default/opencode: enabled by OpenCode · unset OPENCODE_API_KEY',
      '• default/anthropic: subscription · unset ANTHROPIC_API_KEY',
      '• default/gitlab: API key',
      '• second/openai «Second»: ChatGPT plus · 5h — · week 98% 🔄 in 3d 21h · XDG_DATA_HOME=/home/user/.charness/opencode-profiles/second · unset OPENAI_API_KEY',
    ].join('\n'));
    assert.doesNotMatch(answer, /@example\.com|null|third/, 'no email, no empty field, no account that is not signed in');
    // Measured on the real answer of this shape: ~6.4k characters as JSON.
    assert.ok(answer.length < 1500, `short: ${answer.length} characters`);
  });

  it('the settings that keep a worker on the picked account are the whole second line, quoted for the shell: it can be pasted as it is', () => {
    const claudeAccountSettings = { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com', ANTHROPIC_AUTH_TOKEN: '' }, apiKeyHelper: "cat '/data/key'" };
    const [, line, note] = formatClaudeProfilesAnswer({ ...createReport(), claudeAccountSettings }, null, nowMs).split('\n');
    const [, argument] = /^start it with: --settings (.*)$/.exec(line) ?? [];
    assert.match(note, /^\(these settings keep it on the account's own sign-in\)$/);
    assert.deepEqual(JSON.parse(execFileSync('sh', ['-c', `printf %s ${argument}`], { encoding: 'utf8' })), claudeAccountSettings);
    assert.doesNotMatch(formatClaudeProfilesAnswer({ ...createReport(), claudeAccountSettings, recommended: null, pickReason: 'none' }, null, nowMs), /start it with/);
    assert.doesNotMatch(formatClaudeProfilesAnswer(createReport(), null, nowMs), /start it with/, 'none for the default account');
  });

  it('the main account from an agent on an added one: the first line takes that agent\'s folder out of the worker\'s environment', () => {
    const onMain = { ...createReport(), recommended: 'default', pickReason: 'soonestWeeklyReset' as const, claudeUnsetEnv: ['CLAUDE_CONFIG_DIR'], claudeAccountSettings: { env: { ANTHROPIC_BASE_URL: 'https://api.anthropic.com' } } };
    const [first, second] = formatClaudeProfilesAnswer(onMain, null, nowMs).split('\n');
    assert.match(first, /^recommended: default → default profile, start it with env -u CLAUDE_CONFIG_DIR \(/);
    assert.match(second, /^start it with: --settings /);
  });

  it('a key that must not pay for a worker is taken out in front of the account\'s folder', () => {
    const [first] = formatClaudeProfilesAnswer({ ...createReport(), claudeUnsetEnv: ['ANTHROPIC_API_KEY'] }, null, nowMs).split('\n');
    assert.match(first, /^recommended: console → env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR=\/home\/user\/\.charness\/claude-profiles\/console \(/);
  });

  it('an account\'s folder with a space or a quote in its path is quoted in the first line: pasted, it reaches the worker whole; a plain path stays bare', () => {
    for (const configDir of ['/home/user/my data/claude-profiles/console', "/home/user/it's $HOME/console", '/home/user/.charness/claude-profiles/console']) {
      const report = createReport();
      const profiles = report.profiles.map((entry) => (entry.name === 'console' ? { ...entry, configDir } : entry));
      const [first] = formatClaudeProfilesAnswer({ ...report, profiles, claudeUnsetEnv: ['ANTHROPIC_API_KEY'] }, null, nowMs).split('\n');
      const [, launch] = /^recommended: console → (.*) \(API credit first/.exec(first) ?? [];
      assert.equal(execFileSync('sh', ['-c', `${launch} sh -c 'printf %s "$CLAUDE_CONFIG_DIR"'`], { encoding: 'utf8' }), configDir, first);
      if (!/[ ']/.test(configDir)) assert.equal(launch, `env -u ANTHROPIC_API_KEY CLAUDE_CONFIG_DIR=${configDir}`);
    }
  });

  it('an account whose sign-in the asking agent\'s workers would not get says so, not «signed out»', () => {
    const report = createReport();
    const profiles = report.profiles.map((entry) => (entry.name === 'default' ? { ...entry, loggedIn: false, isEligible: false, isSignInOutOfReach: true as const } : entry));
    const line = formatClaudeProfilesAnswer({ ...report, profiles }, null, nowMs).split('\n').find((text) => text.includes(' default')) ?? '';
    assert.match(line, /^✗ default «Main»: signs in only through the machine's environment, which your workers do not get · /);
  });

  it('on OpenCode 2 the accounts have no launch environment: the section says no worker can run on them and names no path', () => {
    const report = createReport();
    const openCodeAccounts = (report.openCodeAccounts ?? []).map(({ env: _env, ...account }) => account);
    const lines = formatClaudeProfilesAnswer({ ...report, openCodeAccounts }, null, nowMs).split('\n');
    assert.deepEqual(lines.slice(lines.findIndex((line) => line.startsWith('OpenCode accounts'))), [
      'OpenCode accounts (workers cannot run on OpenCode 2 accounts yet):',
      '• default/openai: ChatGPT team · 5h 1% 🔄 in 4h · week 98% 🔄 in 3d 20h',
      '• default/opencode: enabled by OpenCode',
      '• default/anthropic: subscription',
      '• default/gitlab: API key',
      '• second/openai «Second»: ChatGPT plus · 5h — · week 98% 🔄 in 3d 21h',
    ]);
  });

  it('on OpenCode 2 an ask by an OpenCode model is sent to Claude instead of to an account no worker can run on, and names nothing to launch with', () => {
    const report = { ...createReport(), openCodeModel: 'openai/gpt-5', workerEnvironment: { MARK: 'x' } };
    assert.match(formatClaudeProfilesAnswer(report, null, nowMs), /^OpenCode worker: pick a signed-in account of `openai`/);
    const lines = formatClaudeProfilesAnswer({ ...report, isWithoutOpenCodeWorkers: true }, null, nowMs).split('\n');
    assert.equal(lines[0], 'OpenCode worker: workers cannot run on OpenCode 2 accounts yet → launch it on Claude: call claude_profiles again with a Claude model and take that answer\'s account — this answer reserved nothing');
    assert.ok(!lines.some((line) => line.startsWith('launch with:')), lines.join('\n'));
  });

  it('an OpenCode account nobody can read is not told as free: a window whose reset passed since is unknown, not 0%', () => {
    const report = createReport();
    const [first, ...others] = report.openCodeAccounts ?? [];
    const readLine = (isStale: boolean) => {
      const buckets = [
        { kind: 'session' as const, percent: 60, resetsAt: '2026-12-15T04:00:00.000Z', scopeModel: null },
        { kind: 'weekly_all' as const, percent: 98, resetsAt: '2026-12-15T05:00:00.000Z', scopeModel: null },
      ];
      const usage = { fetchedAt: '2026-12-13T08:45:22.631Z', source: 'api' as const, buckets, ...(isStale ? { isStale: true, error: 'token expired' } : {}) };
      return formatClaudeProfilesAnswer({ ...report, openCodeAccounts: [{ ...first, usage }, ...others] }, null, nowMs).split('\n').find((line) => line.includes('default/openai'));
    };
    assert.equal(readLine(true), '• default/openai: ChatGPT team · 5h ? · week ? (stale) · unset OPENAI_API_KEY');
    assert.equal(readLine(false), '• default/openai: ChatGPT team · 5h 0% · week 0% · unset OPENAI_API_KEY', 'a window that was read and ended just now is empty');
  });

  it('a used-up OpenCode account is marked ✗ with its reset, the first line sends no worker to it, and with every account used up to none', () => {
    const report = { ...createReport(), openCodeModel: 'openai/gpt-5' };
    const until = '2026-12-15T12:20:27.000Z';
    const withUsedUp = (ids: string[]) => ({
      ...report, openCodeAccounts: report.openCodeAccounts?.map((account) => (ids.includes(account.id) && account.provider === 'openai' ? { ...account, limitedUntil: until } : account)),
    });
    const lines = formatClaudeProfilesAnswer(withUsedUp(['default']), null, nowMs).split('\n');
    assert.match(lines[0], /^OpenCode worker: pick a signed-in account of `openai` .*never one marked ✗/);
    assert.ok(lines.some((line) => line.startsWith(`✗ default/openai: limited until ${until} · ChatGPT team · `)), lines.join('\n'));
    assert.ok(lines.some((line) => line.startsWith('• second/openai')));
    const [allUsedUp] = formatClaudeProfilesAnswer(withUsedUp(['default', 'second']), null, nowMs).split('\n');
    assert.match(allUsedUp, new RegExp(`^OpenCode worker: every signed-in account of \`openai\` is at its limit, the first until ${until} → launch it on Claude`));
    assert.notEqual(buildClaudeProfilesAnswerFingerprint(withUsedUp(['default']), nowMs), buildClaudeProfilesAnswerFingerprint(report, nowMs), 'a list that changed so is sent again');
  });

  it('a resume says so on its second line; a hand-over leads with the NEW worker\'s account, which gets the ✓', () => {
    const resumed = { ...createReport(), recommended: 'default', pickReason: 'warm' as const, resume: { verdict: 'resume' as const, profile: 'default', reason: 'warm' as const, pickReason: 'warm' as const } };
    const [first, second] = formatClaudeProfilesAnswer(resumed, 'default', nowMs).split('\n');
    assert.equal(first, 'recommended: default → default profile, set no CLAUDE_CONFIG_DIR (stays on the warm account)');
    assert.equal(second, 'resume: continue the session under default');
    const stopped = { ...resumed, recommended: 'console', pickReason: 'movedFromLimited' as const, resume: { verdict: 'resume' as const, profile: 'console', reason: 'stoppedByLimit' as const, pickReason: 'movedFromLimited' as const } };
    assert.equal(formatClaudeProfilesAnswer(stopped, 'default', nowMs).split('\n')[1], 'resume: the SAME session at once under console');
    // A cold worker on its own account: `recommended` stays its account, the hand-over names the new one.
    const handOver = { ...resumed, resume: { verdict: 'handOver' as const, profile: 'console', reason: 'cold' as const, pickReason: 'apiCreditFirst' as const } };
    const lines = formatClaudeProfilesAnswer(handOver, 'default', nowMs).split('\n');
    assert.match(lines[0], /^hand over: default is cold .* and console is the pick now .* → do not resume it; call claude_profiles again for the NEW worker/);
    assert.equal(lines[1], 'Claude accounts (✓ next process, • usable, ✗ not; record the id, tell the user the «name»):', 'no resume line under a hand-over');
    assert.ok(lines.includes('✓ console: API credit') && lines.some((line) => line.startsWith('• default «Main»:')));
  });

  it('nothing usable: the first line names what frees up first; a signed-out, refused, unlisted or never-probed account says so', () => {
    const report: ClaudeProfilesReport = {
      ...createReport(),
      recommended: null, pickReason: 'none', nextAvailable: { profile: 'work', at: '2026-12-15T15:00:00.000Z' }, launchOrder: [],
      profiles: [
        createEntry({ name: 'gone', loggedIn: false, isEligible: false }),
        createEntry({ name: 'refused', loggedIn: false, isEligible: false, authRefusal: { reason: 'orgDisabled', at: '2026-12-15T08:00:00.000Z' } }),
        createEntry({ name: 'work', isEligible: false, chainExclusion: 'switchedOff', buckets: [{ kind: 'session', percent: 100, resetsAt: '2026-12-15T15:00:00.000Z', scopeModel: null }] }),
        createEntry({ name: 'fresh', loggedIn: null, usageFetchedAt: null }),
      ],
      openCodeAccounts: [],
    };
    assert.equal(formatClaudeProfilesAnswer(report, null, nowMs), [
      'none usable — next: work at 2026-12-15T15:00:00.000Z [not offered — switched off in the /limits list: work]',
      'Claude accounts (✓ next process, • usable, ✗ not; record the id, tell the user the «name»):',
      '✗ gone: signed out · max · usage not read yet',
      '✗ refused: sign-in refused · max · usage not read yet',
      '✗ work: switched off in the /limits list · max · 5h 100% 🔄 in 6h · week —',
      '• fresh: not probed yet',
    ].join('\n'));
  });

  it('a role on OpenCode whose provider is used up says so in its first line, as an ask by that model does', () => {
    const worker = { role: 'reviewer' as const, cli: 'opencode' as const, model: 'openai/gpt-6-astra', effort: 'medium', isBuiltIn: false, unavailable: null };
    const account = { id: 'default', label: 'openai', isDefault: true, provider: 'openai', loggedIn: true, authKind: 'subscription' as const, unsetEnv: [], usage: null, limitedUntil: '2026-12-21T12:00:00.000Z' };
    const usedUp: ClaudeProfilesReport = { ...createReport(), worker, openCodeAccounts: [account] };
    assert.equal(
      buildClaudeProfilesVerdict(usedUp, null),
      'reviewer: the bot\'s default is opencode run --model openai/gpt-6-astra --variant medium, but every signed-in account of `openai` is at its limit, the first until 2026-12-21T12:00:00.000Z → launch it on Claude: call claude_profiles again with a Claude model and take that answer\'s account — this answer reserved nothing',
    );
    const withFree = { ...usedUp, openCodeAccounts: [account, { ...account, id: 'second', limitedUntil: undefined }] };
    assert.match(buildClaudeProfilesVerdict(withFree, null), /names wins; no Claude account needed$/);
  });

  it('a query by role opens with the role\'s launch; verbose is the verdict and the whole report as JSON', () => {
    const report: ClaudeProfilesReport = { ...createReport(), worker: { role: 'reviewer', cli: 'opencode', model: 'openai/gpt-6-astra', effort: 'medium', isBuiltIn: true, unavailable: null } };
    const openCodeRole = formatClaudeProfilesAnswer(report, null, nowMs).split('\n');
    assert.match(openCodeRole[0], /^reviewer: opencode run --model openai\/gpt-6-astra --variant medium — the bot's default for this role; a model the user or your general delegate skill names wins; no Claude account needed$/);
    // The next process is no Claude account: no ✓, no «next process» in the legend.
    assert.equal(openCodeRole[1], 'Claude accounts (• usable, ✗ not; record the id, tell the user the «name»):');
    assert.ok(openCodeRole.includes('• console: API credit'), 'the pick of the Claude list is not marked');
    assert.ok(!openCodeRole.some((line) => line.startsWith('✓ ')));
    const unavailableRole = { ...createReport(), worker: { role: 'builder' as const, cli: 'claude' as const, model: 'opus', effort: 'medium', isBuiltIn: true, unavailable: 'noClaudeAccount' as const } };
    assert.ok(!formatClaudeProfilesAnswer(unavailableRole, null, nowMs).split('\n').some((line) => line.startsWith('✓ ')), 'a role that cannot run here: its account comes from a second call');
    const claudeRole = { ...createReport(), worker: { role: 'testRunner' as const, cli: 'claude' as const, model: 'haiku', effort: 'low', isBuiltIn: true, unavailable: null } };
    assert.ok(formatClaudeProfilesAnswer(claudeRole, null, nowMs).split('\n').includes('✓ console: API credit'), 'a Claude role keeps its ✓');
    const verbose = formatClaudeProfilesVerboseAnswer(createReport(), null);
    const [verdict, ...json] = verbose.split('\n');
    assert.equal(verdict, 'recommended: console → CLAUDE_CONFIG_DIR=/home/user/.charness/claude-profiles/console (API credit first, as the /limits list allows)');
    assert.deepEqual(JSON.parse(json.join('\n')), JSON.parse(JSON.stringify(createReport())), 'every field, for debugging');
  });
});

describe('the repeat of an unchanged picture', () => {
  it('a plan-only upgrade gets a fresh list on the next call even in the same usage band', () => {
    const memo = createClaudeProfilesAnswerMemo();
    const report = createReport();
    memo.noteFullAnswer('topic', buildClaudeProfilesAnswerFingerprint(report, nowMs), nowMs);
    const upgraded = { ...report, openCodeAccounts: report.openCodeAccounts?.map(account => account.id === 'second' ? { ...account, plan: 'Pro' } : account) };
    const next = nowMs + minuteMs;
    assert.equal(memo.getRepeatSince('topic', buildClaudeProfilesAnswerFingerprint(upgraded, next), next), null);
  });

  it('the fingerprint ignores the clock and a move inside a 10-point step, and moves with the pick, a step, the five-hour ceiling, an account\'s state, an OpenCode account\'s environment', () => {
    const report = createReport();
    const base = buildClaudeProfilesAnswerFingerprint(report, nowMs);
    assert.equal(buildClaudeProfilesAnswerFingerprint(report, nowMs + 20 * minuteMs), base, 'the countdowns move, the picture does not');
    const withDefaultWeekly = (percent: number): ClaudeProfilesReport => ({
      ...report,
      profiles: report.profiles.map((entry) => (entry.name === 'default' ? { ...entry, buckets: [{ kind: 'weekly_all' as const, percent, resetsAt: '2026-12-19T20:59:59.530Z', scopeModel: null }, ...entry.buckets.slice(1)] } : entry)),
    });
    assert.equal(buildClaudeProfilesAnswerFingerprint(withDefaultWeekly(91), nowMs), buildClaudeProfilesAnswerFingerprint(withDefaultWeekly(97), nowMs), 'one step');
    assert.notEqual(buildClaudeProfilesAnswerFingerprint(withDefaultWeekly(89), nowMs), buildClaudeProfilesAnswerFingerprint(withDefaultWeekly(91), nowMs), 'another step');
    const changed: ClaudeProfilesReport[] = [
      { ...report, recommended: 'default', profiles: report.profiles.map((entry) => ({ ...entry, isRecommended: entry.name === 'default' })) },
      { ...report, profiles: report.profiles.map((entry) => (entry.name === 'default' ? { ...entry, buckets: [...entry.buckets, { kind: 'session' as const, percent: 92, resetsAt: '2026-12-15T10:00:00.000Z', scopeModel: null }] } : entry)) },
      { ...report, profiles: report.profiles.map((entry) => (entry.name === 'default' ? { ...entry, isEligible: false, loggedIn: false } : entry)) },
      { ...report, openCodeAccounts: (report.openCodeAccounts ?? []).map((account) => (account.id === 'second' ? { ...account, env: { XDG_DATA_HOME: '/elsewhere' } } : account)) },
      { ...report, relevantBuckets: ['session', 'weekly_all', 'weekly_scoped'] },
    ];
    for (const [index, other] of changed.entries()) assert.notEqual(buildClaudeProfilesAnswerFingerprint(other, nowMs), base, `change #${index}`);
  });

  it('the memo answers a repeat for the same conversation and picture within the hour, never after a forget, a change or the window', () => {
    const memo = createClaudeProfilesAnswerMemo();
    assert.equal(memo.getRepeatSince('-1001111111111:42', 'a', nowMs), null, 'nothing seen yet');
    memo.noteFullAnswer('-1001111111111:42', 'a', nowMs);
    assert.equal(memo.getRepeatSince('-1001111111111:42', 'a', nowMs + 3 * minuteMs), nowMs);
    assert.equal(memo.getRepeatSince('-1001111111111:43', 'a', nowMs + 3 * minuteMs), null, 'another conversation never saw it');
    assert.equal(memo.getRepeatSince('-1001111111111:42', 'b', nowMs + 3 * minuteMs), null, 'the picture changed');
    assert.equal(memo.getRepeatSince('-1001111111111:42', 'a', nowMs + claudeProfilesRepeatWindowMs), null, 'an hour on: a full answer again');
    memo.forget('-1001111111111:42');
    assert.equal(memo.getRepeatSince('-1001111111111:42', 'a', nowMs + 3 * minuteMs), null, 'the agent lost its context');
  });

  it('the repeat answer is the fresh verdict and one line that says since when', () => {
    assert.equal(formatClaudeProfilesRepeatAnswer(createReport(), null, nowMs - 3 * minuteMs, nowMs), [
      'recommended: console → CLAUDE_CONFIG_DIR=/home/user/.charness/claude-profiles/console (API credit first, as the /limits list allows)',
      'Accounts as in your call 3 min ago (nothing that moves a pick changed since); full: true lists them again, verbose: true every field.',
    ].join('\n'));
  });
});

describe('bot.ts forgets the answer where the agent loses its context', () => {
  const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');

  /** A top-level function's body — up to the next top-level declaration. */
  function getFunctionBody(name: string): string {
    const startIdx = botSource.search(new RegExp(`\\nfunction ${name}\\(`));
    assert.notEqual(startIdx, -1, `${name} must exist in bot.ts`);
    const nextIdx = botSource.slice(startIdx + 1).search(/\n(?:async function|function|interface|const|\/\*\*)/);
    return botSource.slice(startIdx, nextIdx === -1 ? undefined : startIdx + 1 + nextIdx);
  }

  it('one memo is handed to the MCP surface, and both context boundaries — a session boundary and a compaction or fresh session — forget it', () => {
    assert.match(botSource, /\nconst claudeProfilesAnswers = createClaudeProfilesAnswerMemo\(\);/);
    assert.match(botSource, /\n {4}claudeProfilesAnswers,\n/, 'the scheduler MCP deps carry it');
    for (const boundary of ['clearThreadContextMarker', 'noteConversationContextReset']) {
      assert.ok(getFunctionBody(boundary).includes('claudeProfilesAnswers.forget(keyToString(key));'), `${boundary} forgets the conversation's last answer`);
    }
  });
});
