/** @description What becomes of a text while `/model` waits for a typed name (`utils/readTypedModel.ts`): a name, an attempt, or words for the agent. */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readTypedModel } from '../utils/readTypedModel';

const read = (text: string, isReplyToPrompt = false) => readTypedModel(text, { isReplyToPrompt });

describe('a text while the bot waits for a model\'s name', () => {
  it('a known name is taken as Claude Code takes it, a reply or not', () => {
    for (const [text, model] of [
      ['Opus 5.5', 'claude-opus-5-5'], ['opus 5,5', 'claude-opus-5-5'], ['claude sonnet 4.6', 'claude-sonnet-4-6'], [' claude-opus-5-5 ', 'claude-opus-5-5'],
      ['Opus', 'opus'], ['opus[1m]', 'opus[1m]'], ['us.anthropic.claude-opus-4-8-v1:0', 'us.anthropic.claude-opus-4-8-v1:0'],
    ]) {
      assert.deepEqual(read(text), { kind: 'take', model }, text);
      assert.deepEqual(read(text, true), { kind: 'take', model }, text);
    }
  });

  it('a name the bot does not know is taken as a reply to the prompt, or with a Claude word in it', () => {
    assert.deepEqual(read('team-prod', true), { kind: 'take', model: 'team-prod' });
    assert.deepEqual(read('anthropic/claude-opus-5-5', true), { kind: 'take', model: 'anthropic/claude-opus-5-5' });
    for (const model of ['claude-opuss-5', 'team-opus', 'opus5', 'my_claude', 'claude-next[1m]', 'vertex:claude-next']) assert.deepEqual(read(model), { kind: 'take', model }, model);
    assert.deepEqual(read('team-prod'), { kind: 'release' });
  });

  it('a file, a link, a path and a bare word with a Claude word in them are the agent\'s, unless they answer the prompt', () => {
    for (const text of ['CLAUDE.md', 'claude.ai', 'claude-notes.md', 'https://example.com/claude-code/issues/1', 'docs/claude-setup', '/opus-4', 'anthropic/claude-opus-5-5', 'claude', 'Claude?', 'opus-5!', '@claude-bot']) {
      assert.deepEqual(read(text), { kind: 'release' }, text);
    }
  });

  it('a number, a name in other letters and a sentence in a reply are attempts: the hint says the agent did not get them', () => {
    for (const text of ['5.5', '2', 'опус 5.5', 'Opus 5.5.1', 'claude 5']) assert.deepEqual(read(text), { kind: 'hint' }, text);
    assert.deepEqual(read('the newest one', true), { kind: 'hint' });
  });

  it('any other text is the agent\'s', () => {
    for (const text of ['ok', 'continue', 'now fix the failing test', 'is opus faster here?', 'fix issue 431 please', 'opus is too slow\nuse less']) {
      assert.deepEqual(read(text), { kind: 'release' }, text);
    }
  });
});
