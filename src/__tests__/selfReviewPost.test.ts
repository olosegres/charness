/**
 * @description What of a self-review section goes to the topic (`utils/selfReviewPost.ts`): the split into items, which items
 * count as posted before, and the text and the memory that come out of it. That every way a compaction reaches the topic obeys
 * it: `compactionInstructionGaps.test.ts` › "the agent carries its proposals over"; across a restart: `state.test.ts` ›
 * "postedSelfReviewItems".
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getSelfReviewItemFingerprint, getSelfReviewItems, getSelfReviewPostPlan, maxPostedSelfReviewItems } from '../utils/selfReviewPost';

/** One proposal as an agent carries it over: the counter and the date in it move, the mistake and the change stay. */
const longItem = '3. Mistake (six times): `cd` in a command moved the working folder of the session. Change: in the launch section of the delegate skill, «read another folder in a subshell».';
const longItemReworded = '7. **Mistake** (more than ten times, again tonight): `cd` in a command moved the working folder of the session. **Change:** in the launch section of the delegate skill, «read another folder in a subshell».';
/** The same proposal as an agent shortens it once its list grows long. */
const longItemShortened = '3. Mistake: `cd` moved the folder. Change: «read in a subshell».';
/** The same frame around another mistake and another change. */
const otherLongItem = '4. Mistake (six times): a report was sent to the user after every single check at night. Change: in the talking section of the orchestration skill, «one short line in quiet hours».';
const lintItem = '1. Mistake: skipped the lint step. Change: a lint line in the commit skill.';
const testsItem = '1. Mistake: skipped the tests step. Change: a tests line in the commit skill.';
const docsItem = '2. Mistake: skipped the docs step. Change: a docs line in the commit skill.';

/** How alike two items are by their fingerprints: what the wording of a test item has to stay at for the test to mean anything. */
function getSimilarity(item: string, otherItem: string): number {
  const words = new Set<string>(getSelfReviewItemFingerprint(item).match(/.{4}/g));
  const otherWords = new Set<string>(getSelfReviewItemFingerprint(otherItem).match(/.{4}/g));
  return (2 * [...words].filter((word) => otherWords.has(word)).length) / (words.size + otherWords.size);
}

/** The plan for `section` after the topic was shown `shownSections`, one compaction after another. */
function getPlanAfter(shownSections: readonly string[], section: string): ReturnType<typeof getSelfReviewPostPlan> {
  const postedItems = shownSections.reduce<string[]>((items, shown) => getSelfReviewPostPlan(shown, items).postedItems, []);
  return getSelfReviewPostPlan(section, postedItems);
}

describe('getSelfReviewItems', () => {
  it('a numbered list: one item per number, with its nested bullets, its unindented «Change» line and a paragraph after a blank line', () => {
    const items = ['1. Mistake: a.\n   - Change: b.', '2) Mistake: c.\n- Change: d.', '**3.** Mistake: e.\n\nChange: f.'];
    assert.deepEqual(getSelfReviewItems(items.join('\n')), items);
  });

  it('bullets, when they are the outermost list: numbered steps inside one stay in it', () => {
    const items = ['- Mistake: a. Change:\n  1. first step\n  2. second step', '- Mistake: b.'];
    assert.deepEqual(getSelfReviewItems(items.join('\n')), items);
  });

  it('numbered headings are items; what stands before the first item and a heading between items are not', () => {
    assert.deepEqual(getSelfReviewItems('Carried over from earlier:\n\n### 1. Mistake: a.\nChange: b.\n\n## New ones\n### 2. Mistake: c.'), ['### 1. Mistake: a.\nChange: b.', '### 2. Mistake: c.']);
  });

  it('no list at all: one item per paragraph', () => {
    assert.deepEqual(getSelfReviewItems('Mistake: a.\nChange: b.\n\nMistake: c.'), ['Mistake: a.\nChange: b.', 'Mistake: c.']);
  });
});

describe('getSelfReviewPostPlan', () => {
  it('nothing posted yet: the section goes out as the agent wrote it, its opening words included', () => {
    const section = `Seen in this session:\n\n${longItem}\n${otherLongItem}`;
    assert.equal(getPlanAfter([], section).text, section);
  });

  it('the same item under another number, with other markdown and moved counters is a repeat', () => {
    assert.equal(getPlanAfter([longItem], longItemReworded).text, null);
  });

  it('an item the agent shortened is a repeat: only a part of its words is left', () => {
    const similarity = getSimilarity(longItem, longItemShortened);
    assert.ok(similarity >= 0.55 && similarity <= 0.7, `the pair is as far apart as real shortened items are: ${similarity}`);
    assert.equal(getPlanAfter([longItem], longItemShortened).text, null);
    assert.equal(getPlanAfter([longItem], `${longItemShortened}\n4. Mistake: b.`).text, '4. Mistake: b.');
  });

  it('only the new items go out, under the agent\'s own numbers', () => {
    assert.equal(getPlanAfter([longItem], `Still waiting for an answer:\n${longItemReworded}\n8. Mistake: b.\n9. Mistake: c.`).text, '8. Mistake: b.\n9. Mistake: c.');
  });

  it('another mistake in the same frame is a new item', () => {
    assert.equal(getPlanAfter([longItem], otherLongItem).text, otherLongItem);
  });

  it('two alike items side by side are two: a posted one hides only the item most like it', () => {
    assert.ok(getSimilarity(lintItem, testsItem) > 0.8, 'one word apart');
    assert.equal(getPlanAfter([lintItem], `${testsItem}\n${lintItem.replace('1.', '2.')}`).text, testsItem);
    const section = `${lintItem}\n${testsItem.replace('1.', '2.')}`;
    assert.equal(getPlanAfter([], section).text, section, 'nor do they hide each other when both are new');
    assert.equal(getPlanAfter([section], section).text, null, 'and both are remembered');
    // Equally like the posted one, which is not listed itself: one of them may be its new wording, never both.
    assert.equal(getSimilarity(lintItem, testsItem), getSimilarity(lintItem, docsItem));
    assert.equal(getPlanAfter([lintItem], `${testsItem}\n${docsItem}`).text, docsItem);
    assert.equal(getPlanAfter([lintItem], `${lintItem}\n${lintItem.replace('1.', '2.')}`).text, null, 'an item the agent wrote twice is one');
  });

  it('a very short item is a repeat only word for word: one other word makes it another mistake', () => {
    assert.equal(getPlanAfter(['1. Mistake: skipped the lint step.'], '5. Mistake: skipped the lint step.').text, null);
    assert.equal(getPlanAfter(['1. Mistake: skipped the lint step.'], '1. Mistake: skipped the tests step.').text, '1. Mistake: skipped the tests step.');
  });

  it('a language written without spaces is told apart by its words too', () => {
    const chineseItem = '1. 错误：未经允许就推送了代码。修改：在说明文件中添加一条规则。';
    assert.equal(getPlanAfter([chineseItem], chineseItem.replace('1. ', '4. ')).text, null);
    const otherChineseItem = '1. 错误：没有运行测试。修改：在提交技能中添加测试步骤。';
    assert.equal(getPlanAfter([chineseItem], otherChineseItem).text, otherChineseItem);
  });

  it('an item that grows a little at every compaction is posted again once it says something else than what was posted', () => {
    // Each wording is close to the one before it, and the last one is far from the one the topic was shown.
    const addedWords = Array.from({ length: 60 }, (_, index) => `case${index}`);
    let postedItems = getSelfReviewPostPlan(longItem, []).postedItems;
    const postedAt: number[] = [];
    for (let count = 1; count <= addedWords.length; count += 1) {
      const plan = getSelfReviewPostPlan(`${longItem} ${addedWords.slice(0, count).join(' ')}`, postedItems);
      if (plan.text !== null) postedAt.push(count);
      postedItems = plan.postedItems;
    }
    assert.equal(postedAt.length, 1, `posted again once on the way: ${JSON.stringify(postedAt)}`);
    assert.ok(postedAt[0] > 20, 'and not for one more case or two');
  });

  it('the memory is bounded and forgets what the agent dropped, never what it still carries', () => {
    const carried = '1. Mistake: carried.';
    let postedItems = getSelfReviewPostPlan(carried, []).postedItems;
    for (let index = 0; index < maxPostedSelfReviewItems + 5; index += 1) {
      postedItems = getSelfReviewPostPlan(`${carried}\n2. Mistake: number${index}.`, postedItems).postedItems;
    }
    assert.equal(postedItems.length, maxPostedSelfReviewItems);
    assert.equal(getSelfReviewPostPlan(carried, postedItems).text, null, 'the carried item is still known');
    assert.notEqual(getSelfReviewPostPlan('1. Mistake: number0.', postedItems).text, null, 'the oldest dropped one is not');
  });

  it('a fingerprint holds no word of the item and stays short whatever the item\'s length', () => {
    const fingerprint = getSelfReviewItemFingerprint(`1. ${Array.from({ length: 1000 }, (_, index) => `word${index}`).join(' ')}`);
    assert.ok(fingerprint.length <= 512, `${fingerprint.length} characters`);
    assert.ok(!fingerprint.includes('word'));
  });
});
