/**
 * @description General's two account-load rows of `/limits_autoswitch` (S3, `utils/accountLoadPickerPlan.ts`): the choices, a hand-edited
 * value's own ✓ button, the callback codec and its bounds.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  accountLoadCallbackRe,
  buildAccountLoadCallbackData,
  listAccountLoadButtons,
  parseAccountLoadCallbackData,
} from '../utils/accountLoadPickerPlan';

describe('accountLoadPickerPlan', () => {
  it('per account: Off, 2, 3, 4, 5, 8; per conversation: Off, 2, 3, 5 — ✓ on the value in force', () => {
    assert.deepEqual(listAccountLoadButtons('perAccount', 3).map(({ value, isChecked }) => `${value}${isChecked ? '✓' : ''}`), ['0', '2', '3✓', '4', '5', '8']);
    assert.deepEqual(listAccountLoadButtons('workers', 0).map(({ value, isChecked }) => `${value}${isChecked ? '✓' : ''}`), ['0✓', '2', '3', '5']);
  });

  it('a value set by hand with no button gets a checked button of its own, in order', () => {
    assert.deepEqual(listAccountLoadButtons('perAccount', 6).map(({ value, isChecked }) => `${value}${isChecked ? '✓' : ''}`), ['0', '2', '3', '4', '5', '6✓', '8']);
    assert.deepEqual(listAccountLoadButtons('workers', 20).map(({ value }) => value), [0, 2, 3, 5, 20]);
  });

  it('the callback data round-trips, fits the 64-byte cap, and refuses anything out of range', () => {
    for (const [kind, value] of [['perAccount', 8], ['workers', 0], ['perAccount', 20]] as const) {
      const data = buildAccountLoadCallbackData(kind, value);
      assert.ok(accountLoadCallbackRe.test(data) && Buffer.byteLength(data) <= 64, data);
      assert.deepEqual(parseAccountLoadCallbackData(data), { kind, value });
    }
    assert.equal(buildAccountLoadCallbackData('perAccount', 3), 'fbk_cap_3');
    assert.equal(buildAccountLoadCallbackData('workers', 5), 'fbk_wpc_5');
    assert.equal(parseAccountLoadCallbackData('fbk_cap_21'), null);
    assert.equal(parseAccountLoadCallbackData('fbk_cap_x'), null);
    assert.equal(parseAccountLoadCallbackData('fbk_rem_60'), null);
  });
});
