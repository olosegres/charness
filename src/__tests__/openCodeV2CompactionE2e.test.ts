/**
 * @description Compaction on an instance moved to OpenCode 2, at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`): the fake
 * OpenCode 2 takes the Charness plugin's calls and the flow plays each compaction out as the server does (the item taken from
 * the inbox, the summary streamed in pieces that cut lines and markers, the history message, the end). The OpenCode 1 runs
 * are `compactionInstructionGapsOpenCodeE2e`, `skillsRestoreOpenCodeE2e` and the `/compact` failure of `openCodeModelTurnE2e`;
 * what the plugin itself puts into the model's requests is covered by its live tests. One flow, in order:
 *
 *   boot → a topic bound to a folder runs a conversation with one turn
 *   → summary HIDDEN, `/compact`: the start notice, the completion line and then the self-review section alone
 *   → summary HIDDEN, the server compacts by itself mid-turn: the section once, the agent's words before and after it
 *   → summary SHOWN, `/compact`: the stream whole, with no marker, no skills block, the section in one message
 *   → `/compact_self_review off`, then on: the plugin is told, and the section is left out, then posted again
 *   → summary SHOWN, the bot restarts in the middle of a `/compact`: the completion line once, the whole summary once
 *   → summary HIDDEN, the bot restarts in the summary's text, or is away until the `/compact` is over: the completion line and the
 *     section once, nothing else of the summary, and the next answer a message of its own (TGC-116)
 *   → a turn fails, then `/compact` fails the same way: asked three times, its failure posted once beside the turn's
 *   → `/compact`, then `/esc` while it runs: one «stopped», and the next message is answered
 *   → `/compact` twice: the second is told that the first still runs, which ends as usual
 *   → `/new` in the middle of a `/compact`, also after a bot restart: nothing more is said of it, and the new conversation works
 *   → the plugin notes a skill given twice: with the operator's line on, ONE silent line at the turn's end
 *   → `/quit` in the middle of a `/compact`: nothing more is said of it
 *
 * A self-review item is posted to a topic once, so each compaction here has one of its own.
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { enDict } from '../i18n/en';
import { instanceSettingsFileName } from '../instanceSettings';
import {
  compactionGapsEndMarker,
  compactionGapsStartMarker,
  compactionSkillsBlockEndMarker,
  compactionSkillsBlockStartMarker,
} from '../opencodePlugin/compactionGuidance';
import { restartCharnessWithState, startCharnessOnInstance } from './e2e/fallbackFlowKit';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const threadId = 186;
const folder = 'ocv2-compaction';
const summaryBody = 'FAKE-SUMMARY-BODY: the refactor is half done.';
const checklistLine = '2. run the suite';
/** The self-review of each compaction, in order: no two have most of their words in common, or the later one would pass for a repeat. */
const sectionTexts = [
  '1. Mistake (repeated): pushed without asking. Change: add a never-push-without-permission rule to CLAUDE.md.',
  '1. Mistake: skipped the lint step before a commit. Change: one line about it in the commit skill.',
  '1. Mistake: restarted the dev server while the owner worked. Change: «reuse first» in tools.md.',
  '1. Mistake: named a cause no log had shown. Change: «measure, then fix» in debugging.md.',
  '1. Mistake: left the user an hour with no answer. Change: «answer at once» on top of the talking section.',
  '1. Mistake: wrote test data over a real file. Change: a guard that refuses paths outside the temp folder.',
  '1. Mistake: read half of a long document. Change: the reading rule says «whole, not the first lines».',
  '1. Mistake: answered in another language than the question. Change: the language rule moves to the first screen.',
  '1. Mistake: ordered cloud servers twice. Change: list what already exists ahead of any purchase.',
];
const skillName = 'fake-review-skill';
const failureReason = 'FAKE-FAILURE: the provider refused this request';

/** A compaction's summary as it is streamed, and the self-review in it. */
interface FlowSummary {
  text: string;
  sectionText: string;
  /** The topic's message with the self-review alone. */
  sectionMessage: string;
}

function buildSummary(sectionText: string): FlowSummary {
  const text = [
    '## Goals',
    summaryBody,
    compactionSkillsBlockStartMarker,
    skillName,
    compactionSkillsBlockEndMarker,
    compactionGapsStartMarker,
    sectionText,
    compactionGapsEndMarker,
    '1. load the skills',
    checklistLine,
  ].join('\n');
  return { text, sectionText, sectionMessage: `${enDict['compact.selfReviewHeader']}\n\n${sectionText}` };
}

/** How long a `/compact` holds the topic's next messages here; every compaction the flow lets run on outlasts it. */
const compactHoldMs = 300;

const flow = new OpenCodeV2Flow({ prefix: 'charness-ocv2compact-', folders: [folder], timings: { openCodeCompactHoldMs: compactHoldMs } });
let topic: TopicDriver;
let sessionId = '';
let serverCompactionCount = 0;
let summaryCount = 0;

const listCompactionCalls = () => flow.fake.plugin.calls.filter((call) => call.method === 'compact');

/** The event stream opens before the session is restored. Only then can a live turn end reach it. */
async function waitForReopenedConversation(): Promise<void> {
  await flow.waitFor('the conversation to be taken up', () =>
    flow.fake.countStreams() === 1 && flow.getCharness().output.includes('[reopening] 1 OpenCode conversations of the default login are settled'));
}

const listToldSelfReviewOff = () => flow.fake.plugin.calls.filter((call) => call.method === 'setSessionFlags').map((call) => call.input.selfReviewOff);
const getNewestMessageId = () => topic.listMessages().at(-1)?.message_id ?? 0;
const listTextsAfter = (messageId: number) => topic.listMessages().filter((message) => message.message_id > messageId).map((message) => message.text);
/** A marker as it is, or HTML-escaped by the bot's formatting. */
const hasMarker = (text: string) => text.includes('<<<') || text.includes('&lt;&lt;&lt;');

/** The summary of the next compaction. */
function takeSummary(): FlowSummary {
  const sectionText = sectionTexts[summaryCount];
  assert.ok(sectionText, 'the flow has a self-review for every compaction');
  summaryCount += 1;
  return buildSummary(sectionText);
}

/** The summary cut in the middle of its lines and markers, as a model streams it. */
function cutSummary({ text, sectionText }: FlowSummary): string[] {
  const cuts = [summaryBody, compactionSkillsBlockStartMarker, skillName, compactionGapsStartMarker, sectionText.slice(0, 20), compactionGapsEndMarker]
    .map((part) => text.indexOf(part) + Math.floor(part.length / 2));
  return [...cuts, text.length].map((cut, index) => text.slice(index === 0 ? 0 : cuts[index - 1], cut));
}

function emit(type: string, data: Record<string, unknown> = {}): void {
  flow.fake.emit(type, { sessionID: sessionId, ...data });
}

function setHistoryMessage(id: string, status: string, fields: Record<string, unknown> = {}): void {
  const others = (flow.fake.messages.get(sessionId) ?? []).filter((message) => message.id !== id);
  flow.fake.messages.set(sessionId, [...others, { id, type: 'compaction', status, time: { created: Date.now() }, ...fields }]);
}

/** The summary as it is written, from its piece `fromPiece` on, and its end. */
function streamSummary(summary: FlowSummary, id: string, reason: 'manual' | 'auto', fromPiece = 0): void {
  for (const piece of cutSummary(summary).slice(fromPiece)) emit('session.compaction.delta', { text: piece });
  setHistoryMessage(id, 'completed', { summary: summary.text });
  emit('session.compaction.ended', { reason, text: summary.text });
}

/** The server takes the compaction the bot asked for into a turn of its own; resolves with its id. */
async function takeCompaction(callsBefore: number): Promise<string> {
  await flow.waitFor('the compaction to be asked for', () => listCompactionCalls().length > callsBefore);
  const id = String(listCompactionCalls()[callsBefore].input.id);
  flow.fake.inbox.splice(flow.fake.inbox.findIndex((item) => item.id === id), 1);
  flow.startTurn(sessionId);
  emit('session.inbox.delivered', { inboxID: id });
  setHistoryMessage(id, 'running');
  emit('session.compaction.started', { reason: 'manual', inputID: id });
  return id;
}

/** `/compact`, still running when the topic is let go; resolves with its id. */
async function startSlowCompact(): Promise<string> {
  const before = getNewestMessageId();
  const callsBefore = listCompactionCalls().length;
  flow.fakeTelegram.pushOperatorMessage(threadId, '/compact');
  const id = await takeCompaction(callsBefore);
  await topic.waitForMessage('the start notice', (message) => message.message_id > before && message.text === enDict['compact.started']);
  return id;
}

/** The server gives up the running compaction, and its turn with it, after the bot's interrupt. */
function abortCompaction(id: string): void {
  const error = { type: 'aborted', message: 'Compaction cancelled' };
  setHistoryMessage(id, 'failed', { error });
  emit('session.compaction.failed', { reason: 'manual', inputID: id, error });
}

const listCompactionLines = (messageId: number) => listTextsAfter(messageId)
  .filter((text) => text.startsWith('✅') || text.startsWith('🧹') || text === enDict['compact.still_running'] || text.startsWith(enDict['compact.failed'].split('{reason}')[0]));

/** `/new` while the compaction `id` runs: the conversation that takes its place answers, and the topic hears no more of `id`. */
async function leaveCompactionByNew(id: string, prompt: string): Promise<void> {
  const before = getNewestMessageId();
  const interruptsBefore = flow.countInterrupts(sessionId);
  flow.fakeTelegram.pushOperatorMessage(threadId, '/new');
  await flow.waitFor('the old conversation to be stopped', () => flow.countInterrupts(sessionId) > interruptsBefore);
  abortCompaction(id);
  flow.fake.activeSessionIds.delete(sessionId);
  emit('session.execution.interrupted', { reason: 'user' });
  const oldSessionId = sessionId;
  await flow.waitFor('the new conversation', () => flow.listSessionIds(folder).at(-1) !== oldSessionId);
  sessionId = flow.listSessionIds(folder).at(-1) ?? '';
  await runTurn(prompt);
  await waitForSendsToDrain();
  assert.deepEqual(listCompactionLines(before), []);
}

async function runCompact(): Promise<FlowSummary> {
  const summary = takeSummary();
  const callsBefore = listCompactionCalls().length;
  flow.fakeTelegram.pushOperatorMessage(threadId, '/compact');
  const id = await takeCompaction(callsBefore);
  streamSummary(summary, id, 'manual');
  await flow.endTurn(sessionId);
  return summary;
}

/** The server's own compaction, inside a running turn. */
function runServerCompaction(): FlowSummary {
  const summary = takeSummary();
  serverCompactionCount += 1;
  emit('session.compaction.started', { reason: 'auto' });
  streamSummary(summary, `msg_server_compaction_${serverCompactionCount}`, 'auto');
  return summary;
}

/** A picker that changes nothing, answered after every send queued before it (sends are first come, first served). */
async function waitForSendsToDrain(): Promise<void> {
  await topic.sendAndAwaitReply('/compact_summary', enDict['compactSummary.title'].split('{state}')[0]);
}

async function setSwitch(command: 'compact_summary' | 'compact_self_review', isOn: boolean): Promise<void> {
  const key = command === 'compact_summary' ? 'compactSummary' : 'compactSelfReview';
  const state = enDict[isOn ? `${key}.on` : `${key}.off`];
  await topic.sendAndAwaitReply(`/${command} ${isOn ? 'on' : 'off'}`, enDict[`${key}.setThisTopic`].replace('{state}', state));
}

/** After the message `before` the topic got the summary, once, and nothing of what is only for the bot. */
async function assertSummaryShownWhole({ sectionText }: FlowSummary, before: number): Promise<void> {
  await topic.waitForMessage('the end of the summary', (message) => message.message_id > before && message.text.includes(checklistLine));
  await waitForSendsToDrain();
  const texts = listTextsAfter(before);
  const shown = texts.join('\n');
  assert.equal(shown.split(summaryBody).length - 1, 1, shown);
  assert.ok(shown.includes(`${enDict['compact.selfReviewHeader']}\n${sectionText}`), `the section under its header: ${shown}`);
  assert.ok(!hasMarker(shown) && !shown.includes(skillName), `no marker and no skills block: ${shown}`);
  assert.equal(texts.filter((text) => text.includes(sectionText)).length, 1);
}

async function runTurn(text: string): Promise<void> {
  await flow.beginTurn(threadId, `${text} a message`);
  flow.say(sessionId, `msg_${text}`, `Done with ${text}.`);
  await topic.waitForMessage(`the answer to ${text}`, (message) => message.text.includes(`Done with ${text}.`));
  await flow.endTurn(sessionId);
}

describe('Compaction on OpenCode 2, end to end', () => {
  before(async () => {
    await flow.setUp();
    topic = flow.createDriver(threadId);
  });

  after(() => flow.tearDown());

  it('boots, binds the topic and runs a turn', async () => {
    await flow.boot();
    await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
    await topic.sendAndAwaitReply('/opencode', 'ready in');
    await flow.waitFor('the conversation', () => flow.listSessionIds(folder).length === 1);
    [sessionId] = flow.listSessionIds(folder);
    await runTurn('OC-1');
    assert.deepEqual(listToldSelfReviewOff(), [false], 'the plugin is told the setting of a new conversation');
  });

  it('summary HIDDEN, /compact: the notices, then the self-review section ALONE', async () => {
    const before = getNewestMessageId();
    const { sectionText, sectionMessage } = await runCompact();
    await topic.waitForMessage('the section', (message) => message.message_id > before && message.text === sectionMessage);
    await waitForSendsToDrain();

    const texts = listTextsAfter(before);
    const startedAt = texts.indexOf(enDict['compact.started']);
    const doneAt = texts.findIndex((text) => text.startsWith('✅'));
    assert.ok(startedAt >= 0 && doneAt > startedAt && texts.indexOf(sectionMessage) > doneAt, `the start notice, the completion line, the section: ${JSON.stringify(texts)}`);
    assert.equal(texts.filter((text) => text.includes(sectionText)).length, 1, 'once');
    assert.ok(!texts.some((text) => text.includes(summaryBody) || text.includes(checklistLine) || hasMarker(text)), `the summary stays hidden: ${JSON.stringify(texts)}`);
  });

  it('summary HIDDEN, the server compacts by itself mid-turn: the section once, the agent\'s words around it', async () => {
    const before = getNewestMessageId();
    await flow.beginTurn(threadId, 'OC-2 a long task');
    flow.say(sessionId, 'msg_OC-2_a', 'Words before the compaction.');
    const { sectionText, sectionMessage } = runServerCompaction();
    flow.say(sessionId, 'msg_OC-2_b', 'Words after the compaction.');
    await topic.waitForMessage('the words after it', (message) => message.message_id > before && message.text.includes('Words after the compaction.'));
    await flow.endTurn(sessionId);
    await topic.waitForMessage('the section', (message) => message.message_id > before && message.text.includes(sectionText));
    await waitForSendsToDrain();

    const texts = listTextsAfter(before);
    assert.ok(texts.some((text) => text.includes('Words before the compaction.')), JSON.stringify(texts));
    assert.deepEqual(texts.filter((text) => text.includes(sectionText)), [sectionMessage]);
    assert.ok(!texts.some((text) => text.includes(summaryBody) || hasMarker(text)), `the summary stays hidden: ${JSON.stringify(texts)}`);
  });

  it('summary SHOWN, /compact: the stream whole, with no marker and no skills block, the section in one message', async () => {
    await setSwitch('compact_summary', true);
    const before = getNewestMessageId();
    const summary = await runCompact();
    await assertSummaryShownWhole(summary, before);
    await setSwitch('compact_summary', false);
  });

  it('/compact_self_review off and on: the plugin is told, and the section is left out, then posted again', async () => {
    await setSwitch('compact_self_review', false);
    await flow.waitFor('the plugin to be told', () => listToldSelfReviewOff().at(-1) === true);
    const before = getNewestMessageId();
    const hidden = [await runCompact()];
    await topic.waitForMessage('the completion line', (message) => message.message_id > before && message.text.startsWith('✅'));
    await flow.beginTurn(threadId, 'OC-3 a long task');
    flow.say(sessionId, 'msg_OC-3_a', 'Working on OC-3.');
    hidden.push(runServerCompaction());
    await flow.endTurn(sessionId);
    await waitForSendsToDrain();
    assert.deepEqual(listTextsAfter(before).filter((text) => hidden.some(({ sectionText }) => text.includes(sectionText))), [], 'although the fake\'s summaries hold a section');

    await setSwitch('compact_self_review', true);
    await flow.waitFor('the plugin to be told again', () => listToldSelfReviewOff().at(-1) === false);
    const onBefore = getNewestMessageId();
    const { sectionMessage } = await runCompact();
    await topic.waitForMessage('the section', (message) => message.message_id > onBefore && message.text === sectionMessage);
  });

  it('summary SHOWN, the bot restarts in the middle of a /compact: the completion line once, the whole summary once', async () => {
    await setSwitch('compact_summary', true);
    const before = getNewestMessageId();
    const summary = takeSummary();
    const callsBefore = listCompactionCalls().length;
    flow.fakeTelegram.pushOperatorMessage(threadId, '/compact');
    const id = await takeCompaction(callsBefore);
    await topic.waitForMessage('the start notice', (message) => message.message_id > before && message.text === enDict['compact.started']);
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await waitForReopenedConversation();
    streamSummary(summary, id, 'manual');
    await flow.endTurn(sessionId);
    await assertSummaryShownWhole(summary, before);
    const texts = listTextsAfter(before);
    assert.equal(texts.filter((text) => text.startsWith('✅')).length, 1, JSON.stringify(texts));
    assert.equal(listCompactionCalls().length, callsBefore + 1, 'it is not asked for again');
    await setSwitch('compact_summary', false);
  });

  for (const { name, isOverWhileAway } of [{ name: 'in the middle of the summary\'s text', isOverWhileAway: false }, { name: 'and is away until it is over', isOverWhileAway: true }]) {
    it(`summary HIDDEN, the bot restarts during a /compact ${name}: the completion line and the section, once, nothing else of it (TGC-116)`, async () => {
      const before = getNewestMessageId();
      const callsBefore = listCompactionCalls().length;
      const summary = takeSummary();
      const piecesBefore = 2;
      const id = await startSlowCompact();
      for (const piece of cutSummary(summary).slice(0, piecesBefore)) emit('session.compaction.delta', { text: piece });
      await flow.getCharness().stop();
      if (isOverWhileAway) {
        streamSummary(summary, id, 'manual', piecesBefore);
        flow.fake.activeSessionIds.delete(sessionId);
        emit('session.execution.succeeded');
      }
      flow.setCharness(await startCharnessOnInstance(flow.getLayout(), flow.fakeTelegram));
      await waitForReopenedConversation();
      if (!isOverWhileAway) {
        streamSummary(summary, id, 'manual', piecesBefore);
        await flow.endTurn(sessionId);
      }
      await topic.waitForMessage('the section', (message) => message.message_id > before && message.text === summary.sectionMessage);
      await runTurn(`OC-AFTER-RESTART-${isOverWhileAway ? 'AWAY' : 'TEXT'}`);
      await waitForSendsToDrain();

      const texts = listTextsAfter(before);
      assert.deepEqual(listCompactionLines(before), [enDict['compact.started'], enDict['compact.done']]);
      assert.equal(texts.filter((text) => text.includes(summary.sectionText)).length, 1, 'the section once');
      assert.ok(!texts.some((text) => text.includes(summaryBody) || text.includes(checklistLine) || hasMarker(text)), `the summary stays hidden: ${JSON.stringify(texts)}`);
      assert.equal(texts.filter((text) => text.startsWith('Done with OC-AFTER-RESTART')).length, 1, 'the next answer is a message of its own');
      assert.equal(listCompactionCalls().length, callsBefore + 1, 'it is not asked for again');
    });
  }

  it('/compact that fails the way the turn before it did: asked three times, posted once beside the turn\'s failure', async () => {
    const error = { type: 'provider.unknown', message: failureReason };
    const before = getNewestMessageId();
    await flow.beginTurn(threadId, 'OC-4 a message');
    await flow.endTurn(sessionId, 'failed', error);
    await topic.waitForMessage('the turn\'s failure', (message) => message.message_id > before && message.text.includes(failureReason));

    const callsBefore = listCompactionCalls().length;
    flow.fakeTelegram.pushOperatorMessage(threadId, '/compact');
    for (const attempt of [0, 1, 2]) {
      const id = await takeCompaction(callsBefore + attempt);
      setHistoryMessage(id, 'failed', { error });
      emit('session.compaction.failed', { reason: 'manual', inputID: id, error });
      await flow.endTurn(sessionId, 'failed', error);
    }
    const failureLine = enDict['compact.failed'].replace('{reason}', failureReason);
    await topic.waitForMessage('the compaction\'s failure', (message) => message.message_id > before && message.text === failureLine);
    await waitForSendsToDrain();

    const failures = listTextsAfter(before).filter((text) => text.includes(failureReason));
    assert.equal(failures.length, 2, `the turn's and the compaction's: ${JSON.stringify(failures)}`);
    assert.equal(listCompactionCalls().length, callsBefore + 3);
    assert.equal(new Set(listCompactionCalls().slice(callsBefore).map((call) => call.input.id)).size, 3, 'each attempt under its own id');
  });

  it('/compact, then /esc while it runs: one «stopped», and the next message is answered', async () => {
    const before = getNewestMessageId();
    const callsBefore = listCompactionCalls().length;
    const interruptsBefore = flow.countInterrupts(sessionId);
    const id = await startSlowCompact();
    flow.fakeTelegram.pushOperatorMessage(threadId, '/esc');
    await flow.waitFor('the interrupt', () => flow.countInterrupts(sessionId) > interruptsBefore);
    abortCompaction(id);
    await flow.endTurn(sessionId, 'interrupted');
    await topic.waitForMessage('the end line', (message) => message.message_id > before && message.text === enDict['compact.stopped']);
    await runTurn('OC-AFTER-ESC');
    await waitForSendsToDrain();
    assert.deepEqual(listCompactionLines(before), [enDict['compact.started'], enDict['compact.stopped']]);
    assert.equal(listCompactionCalls().length, callsBefore + 1, 'it is not asked for again');
  });

  it('/compact twice: the second is told that the first still runs, which ends as usual', async () => {
    const before = getNewestMessageId();
    const callsBefore = listCompactionCalls().length;
    const id = await startSlowCompact();
    await topic.sendAndAwaitReply('/compact', enDict['compact.still_running']);
    streamSummary(buildSummary('none'), id, 'manual');
    await flow.endTurn(sessionId);
    await topic.waitForMessage('the completion line', (message) => message.message_id > before && message.text.startsWith('✅'));
    await waitForSendsToDrain();
    assert.deepEqual(listCompactionLines(before), [enDict['compact.started'], enDict['compact.still_running'], enDict['compact.done']]);
    assert.equal(listCompactionCalls().length, callsBefore + 1);
  });

  it('/new in the middle of a /compact: nothing more is said of it, and the new conversation answers', async () => {
    await leaveCompactionByNew(await startSlowCompact(), 'OC-NEW-1');
  });

  it('/new in the middle of a /compact the bot restarted in: the same', async () => {
    const id = await startSlowCompact();
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await waitForReopenedConversation();
    await leaveCompactionByNew(id, 'OC-NEW-2');
  });

  it('a skill given twice: with the operator\'s line on, ONE silent line at the turn\'s end', async () => {
    const noticeStart = enDict['compact.skillsGivenTwiceNoticeOne'].split('{skills}')[0];
    const listNotices = () => topic.listMessages().filter((message) => message.text.startsWith(noticeStart));
    const settingsPath = path.join(path.dirname(flow.getLayout().envFile), instanceSettingsFileName);
    const settings = fs.existsSync(settingsPath) ? JSON.parse(fs.readFileSync(settingsPath, 'utf8')) : {};
    fs.writeFileSync(settingsPath, JSON.stringify({ ...settings, compaction: { ...settings.compaction, skillsGivenTwiceAlert: true } }));
    assert.deepEqual(listNotices(), []);

    flow.fake.plugin.skillsNotes.set(sessionId, { summaryId: 'msg_server_compaction_note', skills: [{ name: skillName, chars: 4_000 }] });
    await runTurn('OC-5');
    const notice = await topic.waitForMessage('the line', (message) => message.text.startsWith(noticeStart));
    assert.ok(notice.text.startsWith(`${noticeStart}${skillName} — about `), notice.text);
    assert.equal(notice.isSilent, true);
    await runTurn('OC-6');
    await waitForSendsToDrain();
    assert.equal(listNotices().length, 1, 'once');
  });

  it('/quit in the middle of a /compact: nothing more is said of it', async () => {
    const before = getNewestMessageId();
    const id = await startSlowCompact();
    await topic.sendAndAwaitReply('/quit', 'OpenCode stopped');
    abortCompaction(id);
    flow.fake.activeSessionIds.delete(sessionId);
    emit('session.execution.interrupted', { reason: 'user' });
    await waitForSendsToDrain();
    assert.deepEqual(listCompactionLines(before), [enDict['compact.started']]);
  });
});
