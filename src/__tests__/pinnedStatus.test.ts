import { test } from 'node:test';
import * as assert from 'node:assert';
import { runWithLocale } from '../i18n';
import { formatPinnedStatus, type PinnedStatusInputs } from '../pinnedStatus';
import type { BindingData } from '../state';
import { createBotFunctions } from './botSource';

/**
 * @description Tests for the pure pinned-banner formatter. Plan §11 Этап 7
 * polish / §20.5. The bot's `updatePinnedStatus` impure wrapper isn't tested
 * here (would require Telegraf + state mocks); we cover the parts that
 * actually need a regression net — the text layout.
 */

const baseBinding: BindingData = {
  subdir: 'overview',
  createdAt: '2026-05-12T10:00:00Z',
};

/** The banner of a binding whose folder reads as it is bound: every binding but the root's. */
function formatBoundStatus(inputs: Omit<PinnedStatusInputs, 'folderLabel'>): string {
  return formatPinnedStatus({ ...inputs, folderLabel: inputs.binding.subdir });
}

test('formatPinnedStatus: the folder is written by its label, so the work root never reads as a dot', () => {
  const out = formatPinnedStatus({ binding: { ...baseBinding, subdir: '.' }, folderLabel: 'src (root)', agentLabel: null, model: null, isActive: false });
  assert.strictEqual(out, '📁 src (root) · no agent · ⚪ idle');
});

test('formatPinnedStatus: bound but no agent yet', () => {
  const out = formatBoundStatus({
    binding: baseBinding,
    agentLabel: null,
    model: null,
    isActive: false,
  });
  assert.strictEqual(out, '📁 overview · no agent · ⚪ idle');
});

test('formatPinnedStatus: claude idle', () => {
  const out = formatBoundStatus({
    binding: baseBinding,
    agentLabel: 'Claude Code',
    model: null,
    isActive: false,
  });
  assert.strictEqual(out, '📁 overview · Claude Code · ⚪ idle');
});

test('formatPinnedStatus: claude running', () => {
  const out = formatBoundStatus({
    binding: baseBinding,
    agentLabel: 'Claude Code',
    model: null,
    isActive: true,
  });
  assert.strictEqual(out, '📁 overview · Claude Code · 🟢 running');
});

test('formatPinnedStatus: opencode running with model', () => {
  const out = formatBoundStatus({
    binding: baseBinding,
    agentLabel: 'OpenCode',
    model: 'anthropic/claude-3-5-sonnet',
    isActive: true,
  });
  assert.strictEqual(
    out,
    '📁 overview · OpenCode · anthropic/claude-3-5-sonnet · 🟢 running',
  );
});

test('formatPinnedStatus: the effort the session uses — and the next start\'s when it differs', () => {
  const same = formatBoundStatus({ binding: baseBinding, agentLabel: 'Claude Code', model: null, effort: 'medium', isActive: true });
  assert.strictEqual(same, '📁 overview · Claude Code · ⚙️ medium · 🟢 running');
  const diverged = formatBoundStatus({ binding: baseBinding, agentLabel: 'Claude Code', model: null, effort: 'xhigh', effortNextStart: 'medium', isActive: true });
  assert.strictEqual(diverged, '📁 overview · Claude Code · ⚙️ xhigh (medium from the next start) · 🟢 running');
  const noEffort = formatBoundStatus({ binding: baseBinding, agentLabel: 'Terminal', model: null, effort: null, effortNextStart: 'medium', isActive: true });
  assert.strictEqual(noEffort, '📁 overview · Terminal · 🟢 running', 'no effort concept: nothing to say');
});

test('formatPinnedStatus: closed topic suppresses running indicator', () => {
  // A closed topic can still hold a binding (plan D49), and the banner
  // should make the closure obvious — the user can't drive the agent
  // while it's closed, so a `🟢 running` row would just be confusing.
  const out = formatBoundStatus({
    binding: { ...baseBinding, closed: true },
    agentLabel: 'Claude Code',
    model: 'sonnet',
    isActive: true, // even though the adapter still considers itself active
  });
  assert.strictEqual(out, '📁 overview · Claude Code · sonnet · 🔒 closed');
});

test('formatPinnedStatus: closed wins over idle too', () => {
  const out = formatBoundStatus({
    binding: { ...baseBinding, closed: true },
    agentLabel: null,
    model: null,
    isActive: false,
  });
  assert.strictEqual(out, '📁 overview · no agent · 🔒 closed');
});

test('formatPinnedStatus: deep subdir paths are passed through verbatim', () => {
  // `validateSubdir` only allows simple subdirs today, but the banner is
  // dumb on purpose — whatever the binding row has is what the user sees.
  const out = formatBoundStatus({
    binding: { ...baseBinding, subdir: 'overview/api/v2' },
    agentLabel: 'Claude Code',
    model: null,
    isActive: false,
  });
  assert.strictEqual(out, '📁 overview/api/v2 · Claude Code · ⚪ idle');
});

test('formatPinnedStatus: parts are separated by " · " consistently', () => {
  // Regression for any future refactor that tries to be clever with spacing
  // — the separator must stay exactly " · " (space, middle dot, space) so
  // Telegram clients render the banner the same way everywhere.
  const out = formatBoundStatus({
    binding: baseBinding,
    agentLabel: 'X',
    model: 'Y',
    isActive: true,
  });
  const segments = out.split(' · ');
  assert.deepStrictEqual(segments, ['📁 overview', 'X', 'Y', '🟢 running']);
});

test('formatPinnedStatus: an idle agent whose watched workers run says so after its state; none, or a closed topic, adds nothing', () => {
  const inputs = { binding: baseBinding, agentLabel: 'Claude Code', model: 'opus', isActive: false };
  assert.strictEqual(formatBoundStatus({ ...inputs, workerCount: 2 }), '📁 overview · Claude Code · opus · ⚪ idle · ⏳ workers: 2');
  assert.strictEqual(formatBoundStatus({ ...inputs, workerCount: 0 }), '📁 overview · Claude Code · opus · ⚪ idle');
  assert.strictEqual(formatBoundStatus({ ...inputs, binding: { ...baseBinding, closed: true }, workerCount: 2 }), '📁 overview · Claude Code · opus · 🔒 closed');
});

test('formatPinnedStatus: every part the bot words itself is in the language of the topic', () => {
  const render = (inputs: Partial<Omit<PinnedStatusInputs, 'folderLabel'>>): string => runWithLocale('ru', () => formatBoundStatus({
    binding: baseBinding, agentLabel: 'Claude Code', model: null, isActive: false, ...inputs,
  }));
  assert.strictEqual(render({ agentLabel: null }), '📁 overview · нет агента · ⚪ неактивен');
  assert.strictEqual(render({ workerCount: 2 }), '📁 overview · Claude Code · ⚪ неактивен · ⏳ исполнители: 2');
  assert.strictEqual(render({ isActive: true, model: 'opus', effort: 'high', effortNextStart: 'low' }), '📁 overview · Claude Code · opus · ⚙️ high (low со следующего старта) · 🟢 работает');
  assert.strictEqual(render({ binding: { ...baseBinding, closed: true } }), '📁 overview · Claude Code · 🔒 закрыт');
});

test('the pinned line is written in the topic\'s own language, whoever caused the refresh', () => {
  const { computePinnedStatusText } = createBotFunctions<'computePinnedStatusText', unknown[]>(['computePinnedStatusText'], {
    state: { getBinding: () => baseBinding, getAgent: () => null },
    withThreadLocale: (_key: unknown, build: () => unknown) => runWithLocale('ru', build),
    runWithLocale,
    defaultLocale: 'en',
    getFolderLabel: (subdir: string) => subdir,
    getTopicWorkers: () => ({ count: 0 }),
    formatPinnedStatus,
  });
  assert.strictEqual(runWithLocale('en', () => computePinnedStatusText('topic')), '📁 overview · нет агента · ⚪ неактивен');
});
