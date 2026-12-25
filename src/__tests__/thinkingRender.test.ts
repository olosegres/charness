/**
 * @description Unit tests for the pure thinking-render decision helpers
 * (`utils/thinkingRender.ts`) consumed by `bot.ts`'s `handleAgentThinking`
 * (S2). The mode×phase matrix, the answer-start removal rule, and the
 * "thought for {N}s" duration formatter are unit-testable without the Telegraf
 * machinery (same pattern as `statusFlushDecision.test.ts`).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  getThinkingEventAction,
  getThinkingAnswerStartAction,
  getThinkingQueueWithFrame,
  getThinkingQueueAfterClear,
  formatThinkingDurationSeconds,
  parseThinkingDurationSeconds,
} from '../utils/thinkingRender';
import { displayVerbosityModeOptions } from '../utils/displayVerbosity';

describe('getThinkingEventAction — mode × phase matrix', () => {
  // The live indicator is shown in ALL three modes while reasoning; the mode
  // only controls what remains after reasoning ends. These assertions are the
  // load-bearing proof of that contract.

  it('full/live → editLiveDetailed (full reasoning text appended)', () => {
    assert.equal(getThinkingEventAction('full', 'live'), 'editLiveDetailed');
  });
  it('full/done → settleDetailed (the reasoning stays, under a line that says it is over)', () => {
    assert.equal(getThinkingEventAction('full', 'done'), 'settleDetailed');
  });

  it('short/live → editLiveLabel (label only, no body)', () => {
    assert.equal(getThinkingEventAction('short', 'live'), 'editLiveLabel');
  });
  it('short/done → collapseToDuration ("thought for Ns")', () => {
    assert.equal(getThinkingEventAction('short', 'done'), 'collapseToDuration');
  });

  it('minimal/live → editLiveLabel (live indicator still shown, never suppressed)', () => {
    assert.equal(getThinkingEventAction('minimal', 'live'), 'editLiveLabel');
  });
  it('minimal/done → holdForAnswer (indicator stays, id kept for answer-start delete)', () => {
    // CRITICAL: minimal+done must NOT collapse or detach — removal happens on
    // the separate answer-start trigger. If this were a final frame, the id would
    // detach and the answer-start delete could never find the message.
    assert.equal(getThinkingEventAction('minimal', 'done'), 'holdForAnswer');
  });

  it('turnEnd → only minimal deletes: the held indicator goes with the turn, the lines of the other modes stay', () => {
    assert.deepEqual(displayVerbosityModeOptions.map((mode) => [mode, getThinkingEventAction(mode, 'turnEnd')]).sort(),
      [['full', 'noop'], ['minimal', 'delete'], ['short', 'noop']]);
  });
});

describe('getThinkingAnswerStartAction — only minimal removes the message', () => {
  it('minimal → delete (nothing remains once the answer starts)', () => {
    assert.equal(getThinkingAnswerStartAction('minimal'), 'delete');
  });
  it('short → noop (collapsed "thought for Ns" line persists)', () => {
    assert.equal(getThinkingAnswerStartAction('short'), 'noop');
  });
  it('full → noop (full reasoning persists)', () => {
    assert.equal(getThinkingAnswerStartAction('full'), 'noop');
  });

  it('only minimal ever deletes — exhaustive over all modes', () => {
    for (const mode of displayVerbosityModeOptions) {
      const action = getThinkingAnswerStartAction(mode);
      assert.equal(action === 'delete', mode === 'minimal', `mode=${mode}`);
    }
  });
});

describe('getThinkingQueueWithFrame — what waits while a send is on its way', () => {
  const live = (frame: string) => ({ frame, isFinal: false });
  const final = (frame: string) => ({ frame, isFinal: true });

  it('the newest frame of a running thought replaces the one that waits, its last frame too', () => {
    assert.deepEqual(getThinkingQueueWithFrame([live('a')], live('ab')), [live('ab')]);
    assert.deepEqual(getThinkingQueueWithFrame([live('a')], final('ab')), [final('ab')]);
  });

  it('a next thought never replaces what the topic keeps of the one before', () => {
    assert.deepEqual(getThinkingQueueWithFrame([final('first')], live('second')), [final('first'), live('second')]);
    assert.deepEqual(getThinkingQueueWithFrame([final('first'), live('second')], final('second')), [final('first'), final('second')]);
  });
});

describe('getThinkingQueueAfterClear — the thinking message is taken down while frames wait', () => {
  const live = (frame: string) => ({ frame, isFinal: false });
  const final = (frame: string) => ({ frame, isFinal: true });

  it('a thought that still runs goes, with what waits of it', () => {
    assert.deepEqual(getThinkingQueueAfterClear(null, []), { waiting: [], isMessageKept: false });
    assert.deepEqual(getThinkingQueueAfterClear(live('a'), [live('ab')]), { waiting: [], isMessageKept: false });
  });

  it('a thought that ended stays, whether its last frame waits or is on its way', () => {
    assert.deepEqual(getThinkingQueueAfterClear(live('a'), [final('ab')]), { waiting: [final('ab')], isMessageKept: true });
    assert.deepEqual(getThinkingQueueAfterClear(final('ab'), []), { waiting: [], isMessageKept: true });
  });

  it('the next thought behind it goes without having been shown', () => {
    assert.deepEqual(getThinkingQueueAfterClear(live('a'), [final('ab'), live('second')]), { waiting: [final('ab')], isMessageKept: true });
    assert.deepEqual(getThinkingQueueAfterClear(final('ab'), [live('second')]), { waiting: [], isMessageKept: true });
  });
});

describe('formatThinkingDurationSeconds — ms → whole seconds', () => {
  it('rounds to the nearest second', () => {
    assert.equal(formatThinkingDurationSeconds(2400), 2);
    assert.equal(formatThinkingDurationSeconds(2600), 3);
    assert.equal(formatThinkingDurationSeconds(12_000), 12);
  });

  it('floors at 1s — a sub-second burst never reads "thought for 0s"', () => {
    assert.equal(formatThinkingDurationSeconds(400), 1);
    assert.equal(formatThinkingDurationSeconds(1), 1);
  });

  it('guards against non-positive / non-finite input', () => {
    assert.equal(formatThinkingDurationSeconds(0), 1);
    assert.equal(formatThinkingDurationSeconds(-500), 1);
    assert.equal(formatThinkingDurationSeconds(Number.NaN), 1);
  });
});

describe('parseThinkingDurationSeconds — scraped Claude thinking duration → seconds', () => {
  // The Claude backend has no ms timestamps; the duration only exists as the
  // text the TUI renders in a finished block's header / trailer. These cover
  // both scraped shapes and the h/m/s arithmetic.

  it('parses a bare-seconds header ("Thinking for 30s…")', () => {
    assert.equal(parseThinkingDurationSeconds('Thinking for 30s…'), 30);
  });

  it('parses a bold-wrapped minutes+seconds header ("Thinking for *1m 6s*…")', () => {
    assert.equal(parseThinkingDurationSeconds('Thinking for *1m 6s*…'), 66);
  });

  it('parses a "✻ Cooked for 2m 5s" trailer', () => {
    assert.equal(parseThinkingDurationSeconds('✻ Cooked for 2m 5s'), 125);
  });

  it('parses an hours+minutes+seconds duration ("Thinking for 1h 2m 3s…")', () => {
    assert.equal(parseThinkingDurationSeconds('Thinking for 1h 2m 3s…'), 3723);
  });

  it('returns null for a line carrying no duration clause', () => {
    assert.equal(parseThinkingDurationSeconds('Let me think about this problem.'), null);
  });

  it('finds the duration in a multi-line block where only one line carries it', () => {
    const block = [
      '✻ Thinking…',
      'Thinking for *45s*…',
      '  ⎿  Considering the edge cases of the cache layer',
    ].join('\n');
    assert.equal(parseThinkingDurationSeconds(block), 45);
  });
});
