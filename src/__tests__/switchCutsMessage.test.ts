/**
 * @description Whether a switch of the topic cuts off a person's message nothing has come back for yet (TGC-170): the bookkeeping of
 * `bot.ts` as it stands there, and where the switch asks it. The whole way, with a real shell: `switchCutsMessageE2e.test.ts`; that a
 * hand-over notes the message: `terminalInput.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { terminalAdapterName } from '../adapters/adapterNames';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { keyToString } from '../sessionKey';
import { createBotFunctions } from './botSource';

const key = makeTelegramKey(-1001111111111, 170);

function createWorld() {
  const agent = {
    name: 'claude-json-stream',
    isActive: true,
    isBusy: true,
    hasUnreadInput: false,
    checkIsActive: () => agent.isActive,
    checkIsBusy: () => agent.isBusy,
    checkHasUnconsumedInput: () => agent.hasUnreadInput,
  };
  const topicsAwaitingAnswer = new Set<string>();
  const bot = createBotFunctions<'checkIsMessageUnanswered' | 'noteTopicAnswered', unknown[]>(
    ['checkIsMessageUnanswered', 'noteTopicAnswered'],
    { getThreadAdapter: () => agent, keyToString, terminalAdapterName, topicsAwaitingAnswer },
  );
  return { agent, bot, sendMessage: () => { topicsAwaitingAnswer.add(keyToString(key)); } };
}

describe('a message a switch cuts off', () => {
  let world: ReturnType<typeof createWorld>;
  beforeEach(() => { world = createWorld(); });

  it('sent, and nothing came back: it is cut off', () => {
    assert.equal(world.bot.checkIsMessageUnanswered(key), false, 'nobody sent anything');
    world.sendMessage();
    assert.equal(world.bot.checkIsMessageUnanswered(key), true);
  });

  it('something came back: the person sees how far it got', () => {
    world.sendMessage();
    world.bot.noteTopicAnswered(key);
    assert.equal(world.bot.checkIsMessageUnanswered(key), false);
  });

  it('what came back was for the message before, the agent has not read this one: it is cut off', () => {
    world.sendMessage();
    world.agent.hasUnreadInput = true;
    world.bot.noteTopicAnswered(key);
    assert.equal(world.bot.checkIsMessageUnanswered(key), true);
  });

  it('the agent is at rest, or stopped already: the switch cuts nothing off', () => {
    world.sendMessage();
    world.agent.isBusy = false;
    assert.equal(world.bot.checkIsMessageUnanswered(key), false);
    world.agent.isBusy = true;
    world.agent.isActive = false;
    assert.equal(world.bot.checkIsMessageUnanswered(key), false);
  });

  it('a shell tells of no turn: a command nothing came back for is cut off', () => {
    world.agent.name = terminalAdapterName;
    world.agent.isBusy = false;
    world.sendMessage();
    assert.equal(world.bot.checkIsMessageUnanswered(key), true);
  });
});

it('the switch asks before it stops anything, not when a bridge takes the message along, and one line tells of all that is lost', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../bot.ts'), 'utf8');
  const getBody = (head: string): string => source.slice(source.indexOf(head), source.indexOf('\n}\n', source.indexOf(head)));
  const switchBody = getBody('async function switchThreadAdapter(');
  const asked = switchBody.indexOf('const isMessageCutOff = options.endReading === undefined && checkIsMessageUnanswered(key);');
  assert.ok(asked >= 0 && asked < switchBody.indexOf('prev.stopSession(key)'));
  assert.match(switchBody, /cancelEndingConversationRequests\(key, options\.endReading, \{ [^}]*isMessageCutOff \}\);/);
  assert.equal(getBody('function cancelEndingConversationRequests(').match(/tellMessageNotRead\(key, lineKey\)/g)?.length, 2, 'the bot still starting, and up');
  assert.match(getBody('function handleAgentOutput('), /noteTopicAnswered\(key\);/);
  assert.match(getBody('function handleAgentTurnEnded('), /noteTopicAnswered\(key\);/);
});
