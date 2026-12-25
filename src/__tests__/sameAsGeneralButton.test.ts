/** The way back to General: the value stands on the button while a phone shows it whole, else in the message above. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runWithLocale } from '../i18n';
import { appendGeneralValueLine, buildSameAsGeneralButton } from '../utils/sameAsGeneralButton';

test('a value that fits stands on the button, a longer one in the message above it', () => {
  const short = buildSameAsGeneralButton({ value: 'sonnet' });
  assert.deepEqual(short, { label: 'As in General (sonnet)', valueLine: null });
  assert.equal(appendGeneralValueLine('Text', short), 'Text');

  const long = buildSameAsGeneralButton({ value: 'Marketing team · deepseek/deepseek-v4-flash' });
  assert.deepEqual(long, { label: '↩ As in General', valueLine: 'In General: Marketing team · deepseek/deepseek-v4-flash' });
  assert.equal(appendGeneralValueLine('Text', long), 'Text\nIn General: Marketing team · deepseek/deepseek-v4-flash');
});

test('the edge is 40 letters with the ✓, whether the mark is there or not', () => {
  const lastThatFits = 'x'.repeat(40 - 'As in General () ✓'.length);
  for (const isCurrent of [false, true]) {
    const mark = isCurrent ? ' ✓' : '';
    assert.equal(buildSameAsGeneralButton({ value: lastThatFits, isCurrent }).label, `As in General (${lastThatFits})${mark}`);
    assert.equal(buildSameAsGeneralButton({ value: `${lastThatFits}x`, isCurrent }).label, `↩ As in General${mark}`);
  }
});

test('a wide letter counts as two', () => {
  runWithLocale('zh', () => {
    assert.equal(buildSameAsGeneralButton({ value: '市场'.repeat(5) }).valueLine, null);
    assert.equal(buildSameAsGeneralButton({ value: '市场'.repeat(7) }).label, '↩ 同 General');
  });
});

test('a button of one program names it, on the button and in the line', () => {
  assert.equal(buildSameAsGeneralButton({ value: 'Main', program: 'Claude' }).label, 'As in General (Claude · Main)');
  assert.deepEqual(buildSameAsGeneralButton({ value: 'The marketing team of the north', program: 'Claude' }), {
    label: '↩ As in General · Claude',
    valueLine: 'In General: Claude · The marketing team of the north',
  });
});
