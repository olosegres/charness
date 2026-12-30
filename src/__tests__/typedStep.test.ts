/**
 * @description The typed step every settings screen shares (`connectors/telegram/commands/typedStep.ts`): whom a text is for while a topic
 * waits for a typed value, and that a topic waits for one at a time, whatever screen asked. What a screen reads in the text is the
 * screen's: `decideOwnTimeText.test.ts`, `readTypedModel.test.ts`; the step through a real screen: `questionWaitCommand.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createTypedSteps, type TypedStep, type TypedSteps, type TypedText } from '../connectors/telegram/commands/typedStep';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

const askerId = 7;
const screenId = 100;
const otherScreenId = 200;

let harness: CommandHarness;
let steps: TypedSteps;
let isOtherStepAwaited = false;
/** What happened, in order: a redrawn screen, an applied value. */
let events: string[] = [];

/** A step that takes one word, hints at a number and releases a sentence. */
function createStep(overrides: Partial<TypedStep> = {}): TypedStep {
  return {
    userId: askerId,
    messageId: screenId,
    buildPrompt: () => 'Send a word.',
    cancelCallback: 'test_cancel',
    read: (text, { isReplyToPrompt }) => {
      if (/^\d+$/.test(text)) return { kind: 'hint', text: 'That is no word.' };
      if (text.includes(' ') && !isReplyToPrompt) return { kind: 'release' };
      return { kind: 'take', apply: async () => { events.push(`applied ${text}`); return `Set: ${text}`; } };
    },
    redraw: async (messageId) => { events.push(`redrawn ${messageId}`); },
    ...overrides,
  };
}

const type = (text: string, overrides: Partial<TypedText> = {}): Promise<boolean> =>
  steps.takeText(harness.key, { text, senderId: askerId, replyToMessageId: null, isForwarded: false, ...overrides });

describe('the typed step', () => {
  before(async () => { harness = await createCommandHarness(); });
  after(async () => { await harness.stop(); });

  beforeEach(() => {
    isOtherStepAwaited = false;
    events = [];
    harness.replies.length = 0;
    harness.edits.length = 0;
    harness.failingEdits = 0;
    steps = createTypedSteps({ ...harness.core, exitOtherInputSteps: async () => { events.push('other steps ended'); }, checkIsOtherInputAwaited: () => isOtherStepAwaited });
  });

  it('a value is applied, the screen comes back, then the answer is said; the next text is the agent\'s', async () => {
    await steps.open(harness.key, createStep());
    assert.equal(harness.edits.at(-1)?.text, 'Send a word.');
    assert.deepEqual(harness.getKeyboardData(harness.edits.at(-1)), [['test_cancel']]);

    assert.equal(await type('blue'), true);
    assert.deepEqual(events, ['other steps ended', 'applied blue', `redrawn ${screenId}`]);
    assert.deepEqual(harness.replies.map((reply) => reply.text), ['Set: blue']);
    assert.equal(steps.checkIsAwaited(), false);
    assert.equal(await type('red'), false);
  });

  it('an attempt the screen cannot take gets its hint, and the step waits on', async () => {
    await steps.open(harness.key, createStep());
    assert.equal(await type('5'), true);
    assert.deepEqual(harness.replies.map((reply) => reply.text), ['That is no word.']);
    assert.equal(steps.checkIsAwaited(), true);
  });

  it('words for the agent go to it, and the screen gets its buttons back', async () => {
    await steps.open(harness.key, createStep());
    assert.equal(await type('fix the build'), false);
    assert.equal(steps.checkIsAwaited(), false);
    await new Promise(setImmediate);
    assert.equal(events.at(-1), `redrawn ${screenId}`);
  });

  it('a reply to the prompt is told from a reply to another message, which is meant for that one', async () => {
    await steps.open(harness.key, createStep());
    assert.equal(await type('dark blue', { replyToMessageId: screenId }), true);
    await steps.open(harness.key, createStep());
    assert.equal(await type('blue', { replyToMessageId: screenId - 1 }), false);
    assert.equal(steps.checkIsAwaited(), false);
  });

  it('another person\'s text and a forward go their usual way, the step stays', async () => {
    await steps.open(harness.key, createStep());
    assert.equal(await type('blue', { senderId: askerId + 1 }), false);
    assert.equal(await type('blue', { isForwarded: true }), false);
    assert.equal(steps.checkIsAwaited(), true);
  });

  it('a step of another kind armed meanwhile (a key, a name) takes the text, whoever writes', async () => {
    await steps.open(harness.key, createStep());
    isOtherStepAwaited = true;
    assert.equal(await type('blue', { senderId: askerId + 1 }), false);
    assert.equal(steps.checkIsAwaited(), false);
  });

  it('a topic waits for one value: the step of a second screen ends the first one\'s and gives its buttons back', async () => {
    await steps.open(harness.key, createStep());
    await steps.open(harness.key, createStep({ messageId: otherScreenId, read: () => ({ kind: 'take', apply: async () => { events.push('second'); return ''; } }) }));
    assert.ok(events.includes(`redrawn ${screenId}`));

    assert.equal(await type('blue'), true);
    assert.deepEqual(events.slice(-2), ['second', `redrawn ${otherScreenId}`]);
    assert.deepEqual(harness.replies, [], 'an empty answer is not sent');
  });

  it('the same screen opened again is not redrawn over its own prompt', async () => {
    await steps.open(harness.key, createStep());
    await steps.open(harness.key, createStep());
    assert.ok(!events.some((event) => event.startsWith('redrawn')), events.join());
  });

  it('a message that takes no edit: the prompt is sent, and a reply to it is a reply to the prompt', async () => {
    harness.failingEdits = 1;
    await steps.open(harness.key, createStep());
    const promptId = harness.replies.at(-1)?.messageId;
    assert.ok(promptId !== undefined);
    assert.equal(await type('dark blue', { replyToMessageId: promptId }), true);
    assert.equal(events.at(-1), `redrawn ${promptId}`);
  });
});
