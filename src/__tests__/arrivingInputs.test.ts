/**
 * @description The files and voice notes on their way to the agent (`utils/arrivingInputs.ts`), and that `bot.ts` keeps its list by it. The
 * whole path — the stop, the line under the message, the agent that never gets it — is in `messageContextE2e.test.ts`; that an update
 * waits, in `selfUpdateCheckoutE2e.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createArrivingInputs, type ArrivingInput } from '../utils/arrivingInputs';
import { getFunctionBody, getSourceSlice } from './botSource';

const file: ArrivingInput<string> = { key: 'topic A', kind: 'file', messageId: 11 };
const voice: ArrivingInput<string> = { key: 'topic B', kind: 'voice', messageId: 12 };

describe('createArrivingInputs', () => {
  it('counts what is on its way, until it is settled', () => {
    const inputs = createArrivingInputs<string>();
    const fileTicket = inputs.add(file);
    inputs.add(voice);
    assert.equal(inputs.size, 2);
    fileTicket.settle();
    fileTicket.settle();
    assert.equal(inputs.size, 1);
    assert.equal(fileTicket.checkIsLost(), false);
  });

  it('a stop names what is still on its way, in the order it came, once', () => {
    const inputs = createArrivingInputs<string>();
    const voiceTicket = inputs.add(voice);
    const settledTicket = inputs.add({ key: 'topic A', kind: 'voice', messageId: 13 });
    const fileTicket = inputs.add(file);
    settledTicket.settle();
    assert.equal(voiceTicket.checkIsLost(), false, 'nothing is lost while the bot runs');

    assert.deepEqual(inputs.close(), [voice, file]);
    assert.deepEqual([voiceTicket, settledTicket, fileTicket].map((ticket) => ticket.checkIsLost()), [true, false, true]);
    assert.deepEqual(inputs.close(), [], 'nobody is told twice');
    assert.equal(inputs.size, 0);
  });

  it('two messages alike are two inputs', () => {
    const inputs = createArrivingInputs<string>();
    inputs.add({ ...file }).settle();
    inputs.add({ ...file });
    assert.deepEqual(inputs.close(), [file]);
  });

  it('what comes after the stop is not handed over either', () => {
    const inputs = createArrivingInputs<string>();
    inputs.close();
    const ticket = inputs.add(file);
    assert.equal(ticket.checkIsLost(), true);
    assert.equal(inputs.size, 0);
  });
});

describe('the bot\'s list of what is on its way', () => {
  it('an update waits for it as for an album', () => {
    assert.match(getFunctionBody('getUpdateIdleVerdict'), /isInputArriving: albumCollector\.size > 0 \|\| arrivingInputs\.size > 0,/);
  });

  it('nothing the person was told to send again is handed over: each route asks right before its hand-over', () => {
    const voiceJob = getFunctionBody('processVoiceJob');
    const echo = voiceJob.indexOf("t('voice.transcribed'");
    const firstCheck = voiceJob.indexOf('if (arrival.checkIsLost()) return;');
    assert.ok(firstCheck !== -1 && firstCheck < echo, 'after the recognition, before its text is shown');
    assert.match(voiceJob, /if \(arrival\.checkIsLost\(\)\) return;\n(?:\s*\/\/.*\n)+\s*await deliverActivePrompt\(/, 'after the wake of a sleeping conversation');
    assert.match(getFunctionBody('handleSingleFile'), /if \(arrival\.checkIsLost\(\)\) return;\n\s*await deliverPromptByState\(/);
  });

  it('a message is on its way before anything slow starts, and settled however its handling ends', () => {
    const voiceHandler = getSourceSlice("bot.on(message('voice')", 'interface VoiceReply');
    assert.ok(voiceHandler.indexOf('arrivingInputs.add(') < voiceHandler.indexOf('getVoiceTranscriptionQueue(key)'));
    assert.match(voiceHandler, /\.finally\(\(\) => \{\n\s*arrival\.settle\(\);/);
    assert.match(getFunctionBody('handleIncomingFile'), /const arrival = arrivingInputs\.add\([^\n]+\n\s*try \{\n\s*await handleSingleFile\([^\n]+\n\s*\} finally \{\n\s*arrival\.settle\(\);/);
  });
});
