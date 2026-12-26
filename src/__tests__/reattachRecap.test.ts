/**
 * @description Unit coverage for `formatReattachRecap` — the pure renderer of
 * the silent-reattach recap (recover output the agent produced while the bot was
 * down, instead of silently dropping it). The bot owns the anti-spam gate; the
 * formatter just shapes a recap it was asked to render.
 *
 * Locale-agnostic: every catalog shares the recap markers — ⚠️ on the count
 * header, 🔄 on the no-count fallback header, ⏳ on the still-working line, and
 * 👤 / 🤖 on the turn body — so the assertions check those rather than
 * locale-specific words.
 *
 * Test case: N/A — Charness has no Jira tracker. TODO: add a test-case key
 * if one is ever created.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { renderAgentHtml } from '../connectors/telegram/renderAgentHtml';
import { splitMessage } from '../connectors/telegram/messageSplit';
import { checkShouldPostReattachRecap, formatReattachRecap } from '../resumeContext';
import { enDict } from '../i18n/en';
import type { RecentTurn } from '../types';

const turns: RecentTurn[] = [
  { role: 'user', text: 'fix the login bug' },
  { role: 'assistant', text: 'done — patched the token check' },
  { role: 'user', text: 'thanks' },
];

describe('formatReattachRecap', () => {
  it('returns null when there are no turns (nothing to recover)', () => {
    assert.equal(
      formatReattachRecap({ missedCount: 0, turns: [], isActive: false, isWatermarkKnown: false }),
      null,
    );
    // Even a positive count with no turns yields null — there is no body to show.
    assert.equal(
      formatReattachRecap({ missedCount: 7, turns: [], isActive: false, isWatermarkKnown: true }),
      null,
    );
  });

  it('uses the COUNT header (⚠️ + N) when the watermark is known and N>0, with the turn body', () => {
    const out = formatReattachRecap({ missedCount: 5, turns, isActive: false, isWatermarkKnown: true });
    assert.ok(out);
    const header = out.split('\n')[0];
    assert.ok(header.includes('⚠️'), `count header must carry the warning marker: ${header}`);
    assert.ok(header.includes('5'), `count header must carry N: ${header}`);
    assert.ok(!header.includes('🔄'), 'count header must not be the fallback header');
    // The turn body is rendered (shared with the resume context renderer).
    assert.ok(out.includes('👤 fix the login bug'));
    assert.ok(out.includes('🤖 done — patched the token check'));
    // No still-working line when inactive.
    assert.ok(!out.includes('⏳'), 'no status line when isActive=false');
  });

  it('uses the FALLBACK header (🔄, no number) when the watermark is unknown', () => {
    const out = formatReattachRecap({ missedCount: 0, turns, isActive: false, isWatermarkKnown: false });
    assert.ok(out);
    const header = out.split('\n')[0];
    assert.ok(header.includes('🔄'), `fallback header must carry the restart marker: ${header}`);
    assert.ok(!header.includes('⚠️'), 'fallback header must not be the count header');
    // The body still shows the last turns.
    assert.ok(out.includes('🤖 done — patched the token check'));
  });

  it('uses the FALLBACK header when watermark is known but N==0 (no misleading "missed 0")', () => {
    // The bot gates this combo out, but the formatter must still never claim a
    // count when there was none.
    const out = formatReattachRecap({ missedCount: 0, turns, isActive: false, isWatermarkKnown: true });
    assert.ok(out);
    const header = out.split('\n')[0];
    assert.ok(header.includes('🔄'), `expected fallback header: ${header}`);
    assert.ok(!header.includes('⚠️'), 'must not render the count header for N==0');
  });

  it('appends the still-working line (⏳) only when isActive', () => {
    const active = formatReattachRecap({ missedCount: 2, turns, isActive: true, isWatermarkKnown: true });
    assert.ok(active);
    assert.ok(active.includes('⏳'), 'active recap must carry the still-working line');
    // The status line is LAST, below the turn body.
    assert.ok(active.lastIndexOf('⏳') > active.indexOf('🤖 done'), 'status line must be below the body');

    const idle = formatReattachRecap({ missedCount: 2, turns, isActive: false, isWatermarkKnown: true });
    assert.ok(idle);
    assert.ok(!idle.includes('⏳'), 'idle recap must not carry the still-working line');
  });
});

describe('formatReattachRecap: a long one', () => {
  const cutLine = enDict['recap.beginningCutLine'];
  const getRecap = (longTurns: RecentTurn[]): string => {
    const out = formatReattachRecap({ missedCount: 2, turns: longTurns, isActive: true, isWatermarkKnown: true });
    assert.ok(out);
    return out;
  };
  const getMessageCount = (text: string): number => splitMessage(text, undefined, (chunk) => renderAgentHtml(chunk).length).length;

  it('takes a few messages at most: the end of the answer stays, and the reminder says that the beginning is cut', () => {
    const lines = Array.from({ length: 2500 }, (_, index) => `Line ${index + 1} of the long missed answer.`);
    const out = getRecap([{ role: 'user', text: 'count the lines' }, { role: 'assistant', text: lines.join('\n') }]);
    assert.ok(getMessageCount(out) <= 3, `${getMessageCount(out)} messages`);
    const [header, note, body, status, ...others] = out.split('\n\n');
    assert.deepEqual(others, []);
    assert.ok(header.startsWith('⚠️'));
    assert.equal(note, cutLine);
    assert.ok(status.startsWith('⏳'));
    assert.ok(body.startsWith('🤖 Line '), 'whose words these are is still said');
    const shownLines = body.slice('🤖 '.length).split('\n');
    assert.deepEqual(shownLines, lines.slice(-shownLines.length), 'whole lines, up to the last one');
    assert.ok(shownLines.length > 200, 'as much as the messages hold');
  });

  it('what does not fit goes from the oldest on: a short last message brings the end of the one before it', () => {
    const longText = Array.from({ length: 2500 }, (_, index) => `Line ${index + 1}.`).join('\n');
    const out = getRecap([{ role: 'assistant', text: 'An early answer.' }, { role: 'assistant', text: longText }, { role: 'user', text: 'thanks' }]);
    assert.ok(out.includes('Line 2500.\n\n👤 thanks'));
    assert.ok(out.includes(cutLine));
    assert.ok(!out.includes('An early answer.'));
  });

  it('cut inside of a code block it still shows a block, and the words after it as words', () => {
    const code = Array.from({ length: 1500 }, (_, index) => `const value${index + 1} = ${index + 1};`).join('\n');
    const out = getRecap([{ role: 'assistant', text: `Here:\n\n\`\`\`ts\n${code}\n\`\`\`\n\nThat is **all**.` }]);
    const shown = splitMessage(out, undefined, (chunk) => renderAgentHtml(chunk).length).map((chunk) => renderAgentHtml(chunk));
    assert.ok(shown.length <= 3);
    assert.doesNotMatch(shown.join('\n'), /```|\*\*/);
    assert.match(shown[0], /🤖\n<pre><code>const value\d+ = \d+;\n/);
    assert.ok(shown[shown.length - 1].includes('const value1500 = 1500;</code></pre>\n\nThat is <b>all</b>.'));
  });

  it('one endless line is cut too, and never through the middle of a sign', () => {
    const out = getRecap([{ role: 'assistant', text: '😀'.repeat(30_000) }]);
    assert.ok(getMessageCount(out) <= 4);
    assert.match(out, /🤖 (?:😀)+\n\n⏳/u);
  });

  it('one that fits is whole, and no line says anything is cut', () => {
    const text = Array.from({ length: 200 }, (_, index) => `Line ${index + 1} of the missed answer.`).join('\n');
    const out = getRecap([...turns, { role: 'assistant', text }]);
    assert.ok(out.includes(`🤖 ${text}`));
    assert.ok(out.includes('👤 fix the login bug'));
    assert.ok(!out.includes(cutLine));
  });
});

describe('checkShouldPostReattachRecap (anti-spam gate)', () => {
  it('posts known missed output (N>0) in BOTH boot modes', () => {
    for (const isColdStart of [true, false]) {
      assert.equal(
        checkShouldPostReattachRecap({ missedCount: 3, isWatermarkKnown: true, hasTurns: true, isColdStart }),
        true,
        `missedCount>0 must post (isColdStart=${isColdStart})`,
      );
    }
  });

  it('posts the watermark-unknown fallback ONLY on a cold start', () => {
    assert.equal(
      checkShouldPostReattachRecap({ missedCount: 0, isWatermarkKnown: false, hasTurns: true, isColdStart: true }),
      true,
      'cold start + unknown watermark + turns → fallback posts',
    );
    // The live regression: a hot reload of a watermark-less session must STAY
    // SILENT, otherwise every hot rebuild re-spams the last turns (the 14×
    // fallback flood that this gate fixes).
    assert.equal(
      checkShouldPostReattachRecap({ missedCount: 0, isWatermarkKnown: false, hasTurns: true, isColdStart: false }),
      false,
      'hot reload + unknown watermark → silent',
    );
  });

  it('stays silent on a clean reattach (known watermark, nothing missed)', () => {
    for (const isColdStart of [true, false]) {
      assert.equal(
        checkShouldPostReattachRecap({ missedCount: 0, isWatermarkKnown: true, hasTurns: true, isColdStart }),
        false,
        `known watermark + N==0 must be silent (isColdStart=${isColdStart})`,
      );
    }
  });

  it('stays silent when there are no turns to show, even on a cold start', () => {
    assert.equal(
      checkShouldPostReattachRecap({ missedCount: 0, isWatermarkKnown: false, hasTurns: false, isColdStart: true }),
      false,
    );
  });
});
