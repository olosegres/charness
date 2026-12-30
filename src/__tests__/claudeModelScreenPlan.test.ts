/** @description The Claude screens of `/model` (`utils/claudeModelScreenPlan.ts`): what each state shows, and the one ✓. */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildClaudeModelScreen, buildClaudeVersionsScreen, exactModelCallbackRe, getShownClaudeModelName, type ModelScreen } from '../utils/claudeModelScreenPlan';
import { telegramCallbackDataMaxBytes } from '../utils/modelPickerPlan';
import type { ClaudeModelsView } from '../utils/claudeModelVersions';

const view: ClaudeModelsView = {
  versions: { fable: 'claude-fable-5-2', opus: 'claude-opus-5-6', sonnet: 'claude-sonnet-5-6', haiku: 'claude-haiku-5-5' },
  exactModels: ['claude-fable-5-2', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-opus-5', 'claude-opus-4-8', 'claude-haiku-4-5-20251001'],
};
const unknownView: ClaudeModelsView = { versions: {}, exactModels: view.exactModels };
const otherProviderView: ClaudeModelsView = { versions: {}, exactModels: [] };

const getLabels = (screen: ModelScreen): string[][] => screen.rows.map((row) => row.map(({ label }) => label));

function draw(pickedModel: string | null, shownView: ClaudeModelsView = view, isWithNumbers = false): ModelScreen {
  return buildClaudeModelScreen({
    header: 'HEAD', pickedModel, view: shownView, isWithNumbers,
    buildFamilyCallback: (alias) => `pick_${alias}`,
    lastButton: { label: pickedModel === null ? 'General ✓' : 'General', data: 'same' },
  });
}

describe('the first Claude screen of /model', () => {
  it('names the version each short name stands for now, and marks the picked one', () => {
    const screen = draw('opus');
    assert.deepEqual(getLabels(screen), [
      ['Fable · now 5.2', 'Opus · now 5.6 ✓'], ['Sonnet · now 5.6', 'Haiku · now 5.5'], ['Other version…', 'Type a name'], ['General'],
    ]);
    assert.deepEqual(screen.rows.map((row) => row.map(({ data }) => data)), [
      ['pick_fable', 'pick_opus'], ['pick_sonnet', 'pick_haiku'], ['mdlvers', 'mdltype'], ['same'],
    ]);
    assert.equal(screen.text, 'HEAD\n\nA short name (Opus) moves to the new version when one comes out. An exact version stays.');
  });

  it('an exact version is another pick than the short name, though the same model runs', () => {
    assert.deepEqual(getLabels(draw('claude-opus-5-6')), [
      ['Fable · now 5.2', 'Opus · now 5.6'], ['Sonnet · now 5.6', 'Haiku · now 5.5'], ['Other version: Opus 5.6 ✓'], ['Type a name'], ['General'],
    ]);
  });

  it('a name the bot does not know stands on the button it was typed with', () => {
    assert.deepEqual(getLabels(draw('team-prod')).slice(2), [['Other version…'], ['Type a name: team-prod ✓'], ['General']]);
  });

  it('versions that are not known are not shown', () => {
    assert.deepEqual(getLabels(draw('sonnet', unknownView)).slice(0, 3), [['Fable', 'Opus'], ['Sonnet ✓', 'Haiku'], ['Other version…', 'Type a name']]);
  });

  it('behind a gateway or on Bedrock no version is offered; one kept there reads as it was typed', () => {
    assert.deepEqual(getLabels(draw(null, otherProviderView)).slice(2), [['Type a name'], ['General ✓']]);
    assert.deepEqual(getLabels(draw('claude-opus-5-5', otherProviderView)).slice(2), [['Type a name: claude-opus-5-5 ✓'], ['General']]);
  });

  it('says which number picks what only while a number does', () => {
    assert.ok(draw('opus', view, true).text.endsWith('\n\nOr send a number: 1 Fable · 2 Opus · 3 Sonnet · 4 Haiku'));
  });

  it('one ✓ at a time, whatever is picked', () => {
    for (const picked of ['opus', 'claude-opus-5-5', 'team-prod', null]) {
      for (const shownView of [view, unknownView, otherProviderView]) {
        assert.equal(getLabels(draw(picked, shownView)).flat().filter((label) => label.endsWith('✓')).length, 1, `${picked}`);
      }
    }
  });
});

describe('the exact versions', () => {
  it('stand family by family, three in a row, the picked one marked', () => {
    const screen = buildClaudeVersionsScreen({ header: 'HEAD', pickedModel: 'claude-opus-5-5', view });
    assert.deepEqual(getLabels(screen), [['Fable 5.2'], ['Opus 5.6', 'Opus 5.5 ✓', 'Opus 5'], ['Opus 4.8'], ['Haiku 4.5'], ['⬅️ Back']]);
    assert.equal(screen.text, 'HEAD\n\nPick an exact version: it stays when a newer one comes out.');
    for (const { data } of screen.rows.slice(0, -1).flat()) {
      assert.match(data, exactModelCallbackRe);
      assert.ok(Buffer.byteLength(data) <= telegramCallbackDataMaxBytes, data);
    }
  });

  it('a short name marks none of them; a typed older version stands with its family', () => {
    assert.ok(!getLabels(buildClaudeVersionsScreen({ header: '', pickedModel: 'opus', view })).flat().some((label) => label.includes('✓')));
    assert.deepEqual(getLabels(buildClaudeVersionsScreen({ header: '', pickedModel: 'claude-opus-4-5', view }))[2], ['Opus 4.8', 'Opus 4.5 ✓']);
  });
});

it('a screen names the version that runs, not the short name; Claude\'s own choice is «default»', () => {
  assert.equal(getShownClaudeModelName('opus', view.versions), 'Opus 5.6');
  assert.equal(getShownClaudeModelName('opus', {}), 'Opus');
  assert.equal(getShownClaudeModelName('claude-opus-5-5', view.versions), 'Opus 5.5');
  assert.equal(getShownClaudeModelName('team-prod', {}), 'team-prod');
  assert.equal(getShownClaudeModelName(null, view.versions), 'default');
});
