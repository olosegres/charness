/**
 * @description The dev warning that a compaction gave the agent a skill twice, through the REAL compaction module
 * (`connectors/telegram/commands/compaction.ts`) wired to ports (`commandModuleHarness.ts`: a real telegraf instance against the fake
 * Bot API, the real state store, recording topic sends, its own `settings.json`):
 *
 *   • the switch is OFF until the operator turns it on: a report from the adapters is then only logged, nothing reaches the topic;
 *   • General's `/compact_on_idle` has its row (instance-wide): a tap writes `settings.json`
 *     `compaction.skillsGivenTwiceAlert`, confirms, re-renders the ✓; a topic's picker hides the line, and a tap from a topic
 *     changes nothing;
 *   • ON: ONE silent line in the topic — the skills, the extra tokens, roughly — never pinned; a tracker issue's conversation and an
 *     empty report post nothing.
 *
 * The detection itself is `skillsGivenTwice.test.ts`; the whole way from a compaction to the line, `skillsRestoreE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import { getThreadAdapter } from '../adapters/createAdapter';
import { createCompaction } from '../connectors/telegram/commands/compaction';
import type { SessionKey } from '../sessionKey';
import { formatTokenCount } from '../utils/compactOnIdle';
import { createCommandHarness, harnessThreadId, type CommandHarness } from './commandModuleHarness';

const waitStepMs = 25;
const waitTimeoutMs = 10_000;
const trackerKey: SessionKey = { platform: 'jira', space: 'PROJ', thread: 'PROJ-1' };
const skills = [{ name: 'big-skill', chars: 40_000 }, { name: 'small-skill', chars: 2_000 }];
const expectedNotice = `⚠️ Dev warning: this compaction gave the agent the same skills twice: big-skill, small-skill — about ${formatTokenCount(10_500)} extra tokens. Nothing to do right now; if you see this often, tell the bot's developers. Switch it off in /compact_on_idle in General.`;
/** One skill reads in the singular. */
const expectedOneSkillNotice = "⚠️ Dev warning: this compaction gave the agent the same skill twice: small-skill — about 500 extra tokens. Nothing to do right now; if you see this often, tell the bot's developers. Switch it off in /compact_on_idle in General.";

let harness: CommandHarness;
let compaction: ReturnType<typeof createCompaction>;
let isGeneralTopic = false;

async function waitUntil(description: string, check: () => boolean): Promise<void> {
  const deadline = Date.now() + waitTimeoutMs;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, waitStepMs));
  }
}

function readStoredSwitch(): unknown {
  return JSON.parse(fs.readFileSync(harness.settingsPath, 'utf8')).compaction?.skillsGivenTwiceAlert;
}

describe('the skills-given-twice dev warning: its switch and its line, through the compaction module', () => {
  before(async () => {
    harness = await createCommandHarness();
    compaction = createCompaction({
      ...harness.core,
      compactSelfReviewFlagDirs: harness.compactSelfReviewFlagDirs,
      ...harness.compactionSettingsPorts,
      checkIsGeneral: () => isGeneralTopic,
      startTypingLoader: () => {},
      forwardPromptToAgent: async () => {},
      pendingQuestions: new Map(),
      clearPendingQuestion: () => {},
      closeQuestionMessage: async () => true,
      setQuestionAsideAtIdle: async () => false,
      idleWindowMs: 55 * 60 * 1000,
      checkIsLimitWaitArmed: () => false,
      surfaceOpenCodeSignInNeeded: async () => ({ isPosted: true, text: '' }),
      suspendThreadSession: async () => {},
      readSleepingContext: async () => null,
      checkIsPutToSleep: () => false,
      resumeSleepingSessionForCompaction: async () => false,
      getThreadAdapter,
      deliverLabel: async () => 'forwarded',
      resumeSleepingSessionForPrompt: async () => false,
      checkIsStarting: () => false,
      closeOrphanQuestionMessage: async () => true,
      notePersonActivity: () => {},
    });
    compaction.registerCompactionCommands();
    compaction.registerCompactionCallbacks();
  });

  after(async () => {
    await harness.stop();
  });

  it('OFF by default: a report is logged only — nothing reaches the topic', async () => {
    const repliesBefore = harness.replies.length;
    await compaction.noteSkillsGivenTwice(harness.key, skills);
    assert.equal(harness.replies.length, repliesBefore);
  });

  it('General\'s picker has the row, ✓ on «Warnings off»; a tap writes settings.json, confirms and moves the ✓; a topic hides the line', async () => {
    isGeneralTopic = true;
    await harness.runCommand('compact_on_idle');
    const shown = harness.replies.at(-1);
    assert.deepEqual(harness.getKeyboardData(shown).at(-1), ['coi_st_on', 'coi_st_off'], 'the last row');
    assert.deepEqual(harness.getKeyboardLabels(shown).at(-1), ['⚠️ Warnings on', 'Warnings off ✓']);
    assert.match(shown?.text ?? '', /⚠️ Dev warning when a compaction gives the agent a skill twice: OFF \(all topics\)\./);

    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'idle picker');
    await harness.tapButton(picker, 'coi_st_on');
    assert.equal(readStoredSwitch(), true);
    assert.equal(harness.replies.at(-1)?.text, '✅ Dev warning when a compaction gives the agent a skill twice: ON for ALL topics.');
    await waitUntil('the row to be re-rendered', () => {
      const edit = harness.edits.filter((candidate) => candidate.messageId === picker).at(-1);
      return harness.getKeyboardLabels(edit).at(-1)?.[0] === '⚠️ Warnings on ✓' && (edit?.text.includes('a skill twice: ON (all topics)') ?? false);
    });

    isGeneralTopic = false;
    await harness.runCommand('compact_on_idle');
    const topicPicker = harness.replies.at(-1);
    assert.equal(harness.getKeyboardData(topicPicker).flat().some((data) => data.startsWith('coi_st_')), false, 'no instance-wide button in a topic');
    assert.doesNotMatch(topicPicker?.text ?? '', /Dev warning/);
    await harness.tapButton(picker, 'coi_st_off');
    assert.equal(readStoredSwitch(), true, 'a tap from a topic changes nothing');
  });

  it('ON: one silent line in the topic — the skills and the extra tokens, never pinned, one skill in the singular; a tracker issue and an empty report post nothing', async () => {
    const repliesBefore = harness.replies.length;
    await compaction.noteSkillsGivenTwice(harness.key, skills);
    const posted = harness.replies.slice(repliesBefore);
    assert.equal(posted.length, 1);
    assert.equal(posted[0].text, expectedNotice);
    assert.deepEqual(posted[0].extra, { disable_notification: true }, 'silent, and no pin option');
    assert.equal(posted[0].options, undefined);

    await compaction.noteSkillsGivenTwice(harness.key, [skills[1]]);
    assert.equal(harness.replies.at(-1)?.text, expectedOneSkillNotice, 'one skill: the singular');

    await compaction.noteSkillsGivenTwice(trackerKey, skills);
    await compaction.noteSkillsGivenTwice(harness.key, []);
    assert.equal(harness.replies.length, repliesBefore + 2);
  });

  it('back OFF from General: nothing reaches the topic again', async () => {
    isGeneralTopic = true;
    const picker = harness.fakeTelegram.pushOperatorMessage(harnessThreadId, 'idle picker');
    await harness.tapButton(picker, 'coi_st_off');
    assert.equal(readStoredSwitch(), false);
    const repliesBefore = harness.replies.length;
    await compaction.noteSkillsGivenTwice(harness.key, skills);
    assert.equal(harness.replies.length, repliesBefore);
  });
});
