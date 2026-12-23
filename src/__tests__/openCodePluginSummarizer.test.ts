/**
 * @description The parts of the Charness plugin's summarizer a real server cannot be made to show in a test: which model of a
 * catalog it picks, where a source is cut, and a cheap model that never answers. The rest: `openCodePluginSummarizerLive.test.ts`.
 * Test case: N/A — Charness has no Jira tracker.
 */

import { describe, test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { ModelInfo } from '../opencodePlugin/openCodeApi';
import { pickSummaryModel } from '../opencodePlugin/pickSummaryModel';
import { createSourceLines, getBoundedLines, summarizeText } from '../opencodePlugin/summarizeText';

function createModel(id: string, released: number, changes: Partial<ModelInfo> = {}): ModelInfo {
  return { id, providerID: 'openai', family: 'gpt-luna', status: 'active', enabled: true, time: { released }, variants: [], ...changes };
}

const siblings = ['fast', 'flex', 'pro', 'mini', '20260101'].map((suffix) => createModel(`gpt-6-luna-${suffix}`, 900));

describe('the model that summarizes', () => {
  test('the plain newest model of the family, never a sibling of it, with the low variant when it has one', () => {
    const models = [...siblings, createModel('gpt-5-luna', 100), createModel('gpt-6-luna', 200, { variants: [{ id: 'none' }, { id: 'low' }] })];
    assert.deepEqual(pickSummaryModel(models, 'openai'), { providerID: 'openai', id: 'gpt-6-luna', variant: 'low' });
    assert.deepEqual(pickSummaryModel([...models, createModel('gpt-7-luna', 300)], 'openai'), { providerID: 'openai', id: 'gpt-7-luna' });
  });

  test('a deprecated or disabled model is passed over; with the plain one disabled its siblings do not stand in', () => {
    const newest = createModel('gpt-7-luna', 300, { status: 'deprecated' });
    assert.equal(pickSummaryModel([newest, createModel('gpt-6-luna', 200)], 'openai')?.id, 'gpt-6-luna');
    assert.equal(pickSummaryModel([createModel('gpt-6-luna', 200, { enabled: false }), createModel('gpt-6-luna-fast', 900)], 'openai'), undefined);
  });

  test('models released the same day: the highest id', () => {
    const gemini = (id: string) => createModel(id, 100, { providerID: 'google', family: 'gemini-flash' });
    assert.equal(pickSummaryModel([gemini('gemini-3.8-flash'), gemini('gemini-flash-latest')], 'google')?.id, 'gemini-flash-latest');
  });

  test('only the providers with a cheap family, each among its own models', () => {
    const haiku = (providerID: string) => createModel('claude-haiku-5', 100, { providerID, family: 'claude-haiku' });
    assert.equal(pickSummaryModel([haiku('anthropic')], 'anthropic')?.id, 'claude-haiku-5');
    assert.equal(pickSummaryModel([haiku('claude-agent')], 'claude-agent')?.id, 'claude-haiku-5');
    assert.equal(pickSummaryModel([haiku('anthropic')], 'claude-agent'), undefined);
    assert.equal(pickSummaryModel([createModel('gpt-6-luna', 100, { providerID: 'openrouter' })], 'openrouter'), undefined);
  });
});

describe('the part of a source one summary takes', () => {
  const lines = createSourceLines('one\ntwo\nthree\n');

  test('lines are numbered; a closing line break makes none', () => {
    assert.deepEqual(getBoundedLines(lines), { text: '1: one\n2: two\n3: three', lastNumber: 3, isCut: false });
  });

  test('cut between lines, by characters and by bytes', () => {
    assert.deepEqual(getBoundedLines(lines, 15), { text: '1: one\n2: two', lastNumber: 2, isCut: true });
    const cyrillic = createSourceLines('д'.repeat(10) + '\n' + 'д'.repeat(10));
    assert.deepEqual(getBoundedLines(cyrillic, 1000, 30), { text: `1: ${'д'.repeat(10)}`, lastNumber: 1, isCut: true });
  });

  test('a single line longer than the bound is cut inside', () => {
    assert.deepEqual(getBoundedLines(createSourceLines('x'.repeat(100)), 10), { text: '1: xxxxxxx', lastNumber: 1, isCut: true });
  });
});

describe('a cheap model that never answers', () => {
  test('gives up after 60 s, says so and stops the call', async (context) => {
    context.mock.timers.enable({ apis: ['setTimeout'] });
    let signal: AbortSignal | undefined;
    const silent = { experimental: { generate: { text: (_input: object, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      return new Promise<{ text: string }>((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped'))));
    } } } };
    let summary: object | undefined;
    const pending = summarizeText(silent, { model: { providerID: 'openai', id: 'gpt-6-luna' }, subject: 'a.md', intent: 'x', numberedSource: '1: a' })
      .then((result) => { summary = result; });
    context.mock.timers.tick(59_999);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(summary, undefined);
    assert.equal(signal?.aborted, false);
    context.mock.timers.tick(1);
    await pending;
    assert.deepEqual(summary, { isMade: false, reason: 'gpt-6-luna did not answer within 60 s' });
    assert.equal(signal?.aborted, true);
  });
});
