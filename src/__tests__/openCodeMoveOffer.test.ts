/**
 * @description The offer to make a waiting OpenCode account move now (`connectors/telegram/commands/openCodeMoveOffer.ts`) over its
 * ports (`commandModuleHarness.ts`): the message names what the move waits for and carries «Switch now»; the tap makes the move and
 * takes the button and the line about it off, waits only for a turn that runs again and says so, and does nothing for a move that waits no more or a person
 * who is no admin. When the move is offered and what the tap does to it: `openCodePendingMoves.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createOpenCodeMoveOffer } from '../connectors/telegram/commands/openCodeMoveOffer';
import { formatOpenCodeMoveWait } from '../utils/openCodeMoveWait';
import { formatRunningWork } from '../utils/runningWorkText';
import type { OpenCodeSwitchNowResult } from '../utils/openCodePendingMoves';
import { runWithLocale } from '../i18n';
import { createCommandHarness, type CommandHarness } from './commandModuleHarness';

const token = 1766750000001;
let harness: CommandHarness;
let feature: ReturnType<typeof createOpenCodeMoveOffer>;
let result: OpenCodeSwitchNowResult = 'made';
const taps: number[] = [];
const waitText = 'Switches to «Work» when this ends: «npm run dev».';
/** The messages whose keyboard was taken off. */
const strippedMessageIds: number[] = [];

async function offer(offerToken = token): Promise<number> {
  const messageId = await feature.postOffer(harness.key, { name: 'Work', work: '«npm run dev»', token: offerToken });
  assert.ok(messageId !== null);
  return messageId;
}

/** The messages edited since `count` edits, with what each says now; none keeps a button. */
function listEditsSince(count: number): Array<[number | null | undefined, string | undefined]> {
  return harness.edits.slice(count).map((edit) => {
    assert.deepEqual(harness.getKeyboardData(edit), []);
    return [edit.messageId, edit.text];
  });
}

describe('openCodeMoveOffer: «Switch now» over its ports', () => {
  before(async () => {
    harness = await createCommandHarness();
    feature = createOpenCodeMoveOffer({
      ...harness.core,
      editThreadKeyboard: async (_key, messageId, keyboard) => {
        assert.equal(keyboard, null);
        strippedMessageIds.push(messageId);
        return true;
      },
      switchNow: (_key, tapped) => {
        taps.push(tapped);
        return result;
      },
      getWaitingName: () => 'Work',
    });
    feature.registerOpenCodeMoveOfferCallbacks();
  });

  beforeEach(() => {
    result = 'made';
    taps.length = 0;
    strippedMessageIds.length = 0;
    harness.isAuthorised = true;
  });

  after(() => harness.stop());

  it('names the command the move waits for and offers to switch now, saying that this stops it', async () => {
    const messageId = await offer();
    const sent = harness.replies.at(-1);
    assert.equal(sent?.messageId, messageId);
    assert.equal(sent?.text, `${waitText}\n«Switch now» stops it.`);
    assert.deepEqual(harness.getKeyboardLabels(sent), [['Switch now']]);
    assert.deepEqual(harness.getKeyboardData(sent), [[`ocmv_${token}`]]);
  });

  it('a tap makes the move and takes the button and the line about it off; a second one already on its way changes nothing and claims nothing', async () => {
    const messageId = await offer(token + 1);
    const editsBefore = harness.edits.length;
    await harness.tapButton(messageId, `ocmv_${token + 1}`);
    assert.deepEqual([taps, listEditsSince(editsBefore)], [[token + 1], [[messageId, waitText]]]);
    const answersBefore = harness.fakeTelegram.callbackAnswers.length;
    await harness.tapButton(messageId, `ocmv_${token + 1}`);
    assert.deepEqual(taps, [token + 1]);
    assert.equal(harness.fakeTelegram.callbackAnswers.slice(answersBefore).filter(Boolean).length, 0, 'not «nothing was switched»');
  });

  it('a tap while a turn runs again: the message says that the move waits for the turn, with no button', async () => {
    result = 'waitsForTurn';
    const messageId = await offer(token + 2);
    await harness.tapButton(messageId, `ocmv_${token + 2}`);
    const edit = harness.edits.at(-1);
    assert.deepEqual([edit?.messageId, edit?.text], [messageId, 'Switches to «Work» when the current turn ends.']);
    assert.deepEqual(harness.getKeyboardData(edit), []);
  });

  it('a button of a move that waits no more (made, cancelled, before a restart) says it is out of date and goes', async () => {
    result = 'stale';
    const messageId = await offer(token + 3);
    const editsBefore = harness.edits.length;
    await harness.tapButton(messageId, `ocmv_${token + 3}`);
    assert.equal(harness.fakeTelegram.callbackAnswers.at(-1), 'This question is out of date — nothing was switched.');
    assert.deepEqual(listEditsSince(editsBefore), [[messageId, waitText]]);
  });

  it('a tap on an offer the bot before posted: its words are read off the message', async () => {
    result = 'stale';
    const editsBefore = harness.edits.length;
    await harness.tapButton(701, `ocmv_${token + 5}`, undefined, `${waitText}\n«Switch now» stops it.`);
    assert.deepEqual(listEditsSince(editsBefore), [[701, waitText]]);
  });

  it('a person who is no admin cannot switch', async () => {
    harness.isAuthorised = false;
    await harness.tapButton(700, `ocmv_${token + 4}`);
    assert.deepEqual([taps, strippedMessageIds], [[], []]);
  });

  it('withdrawing an offer (the work ended, the move is cancelled) leaves what the move waited for; the button and the line about it go', async () => {
    const messageId = await offer(token + 6);
    const editsBefore = harness.edits.length;
    await feature.withdrawOffer(harness.key, messageId);
    assert.deepEqual([listEditsSince(editsBefore), strippedMessageIds], [[[messageId, waitText]], []]);
  });

  it('an offer whose words are not known any more loses the button alone', async () => {
    const editsBefore = harness.edits.length;
    await feature.withdrawOffer(harness.key, 612);
    assert.deepEqual([listEditsSince(editsBefore), strippedMessageIds], [[], [612]]);
  });
});

describe('what a waiting move waits for, in words', () => {
  const task = (description: string) => ({ taskId: 'job_1', description });

  it('names each work left running; a long or many-line command is cut to one short line, and of many only the first three are named', () => {
    assert.equal(formatRunningWork([]), null);
    assert.equal(formatRunningWork([task('npm run dev'), { taskId: 'job_2', description: '' }]), '«npm run dev», job_2');
    const long = formatRunningWork([task(`node <<'END'\n  ${'😀'.repeat(200)}\nEND`)]);
    assert.ok(long !== null && long.startsWith('«node <<\'END\' 😀') && long.endsWith('…»') && !long.includes('\n'), long ?? '');
    assert.ok([...long].length <= 65, `${[...long].length} characters`);
    assert.equal(formatRunningWork(['a', 'b', 'c', 'd', 'e'].map(task)), '«a», «b», «c», +2');
  });

  it('says the turn when no work is named', () => {
    assert.equal(formatOpenCodeMoveWait('Work', null), 'Switches to «Work» when the current turn ends.');
    assert.equal(formatOpenCodeMoveWait('Work', '«npm run dev»'), 'Switches to «Work» when this ends: «npm run dev».');
    assert.equal(runWithLocale('ru', () => formatOpenCodeMoveWait('Work', '«npm run dev»')), 'Переключится на «Work», когда закончится: «npm run dev».');
  });
});
