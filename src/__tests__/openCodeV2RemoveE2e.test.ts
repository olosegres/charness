/**
 * @description The conversations of all OpenCode 2 accounts in one list, and an account that is removed without losing any of them, at
 * PROCESS level (`openCodeE2e/openCodeV2MoveKit.ts`: a stand-in server and a store per account). How a removal goes when a step of it
 * fails is `openCodeAccountRemoval.test.ts` and `openCodeV2Removal.test.ts`; the real binary is
 * `openCodeV2Harness/openCodeV2MoveLive.test.ts`. One flow, in order:
 *
 *   boot → three topics of one folder on three accounts: `/sessions` lists each conversation once, whichever topic asks
 *   → a conversation another topic has awake on another account is picked: it goes on here, and is still listed once
 *   → a store cannot be read: the account is named under the list of the others
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { getOpenCodeV2DatabasePath } from '../openCodeV2/storePaths';
import type { FakeTelegramMessage } from './telegramE2e/fakeTelegram';
import { OpenCodeV2MoveFlow, type MoveTopic } from './openCodeE2e/openCodeV2MoveKit';

const listFolder = 'ocv2-remove-list';
const defaultTopic: MoveTopic = { threadId: 331, folder: listFolder };
const workTopic: MoveTopic = { threadId: 332, folder: listFolder };
const secondTopic: MoveTopic = { threadId: 333, folder: listFolder };
const flow = new OpenCodeV2MoveFlow('charness-ocv2remove-', [defaultTopic]);
const sessionIds = new Map<MoveTopic, string>();

function getSessionId(topic: MoveTopic): string {
  const sessionId = sessionIds.get(topic);
  assert.ok(sessionId);
  return sessionId;
}

/** `/sessions` in the topic: the message, and its lines for conversations without their numbers and times. */
async function openSessions(topic: MoveTopic): Promise<{ message: FakeTelegramMessage; titles: string[] }> {
  const message = await flow.createDriver(topic.threadId).sendAndAwaitReply('/sessions', 'Sessions to resume');
  const titles = message.text.split('\n').flatMap((line) => /^\d+\. (.*) \([^()]*\)$/.exec(line)?.[1] ?? []);
  return { message, titles };
}

describe('OpenCode 2: the conversations of all accounts, and removing an account, end to end', () => {
  before(async () => {
    await flow.setUpAccounts();
    await flow.boot();
  });

  after(() => flow.tearDown());

  it('`/sessions` lists the folder\'s conversations of every account once, whichever account the topic is on', async () => {
    const accounts = [[defaultTopic, 'default', null], [workTopic, 'work', 'Work'], [secondTopic, 'second', 'Second']] as const;
    for (const [topic, store, name] of accounts) {
      const driver = await flow.openTopic(topic);
      if (name !== null) await driver.sendAndAwaitReply(`/accounts use ${name}`, `OpenCode account for this topic: ${name}`);
      sessionIds.set(topic, await flow.ask(topic, `LIST-${store} hello`, store));
    }
    const checkIsNamed = (topic: MoveTopic) => flow.fake.findStoreOf(getSessionId(topic)).sessions.find((session) => session.id === getSessionId(topic))?.title !== undefined;
    await flow.waitFor('the conversations to be named', () => accounts.every(([topic]) => checkIsNamed(topic)));
    for (const [topic] of accounts) {
      const { message, titles } = await openSessions(topic);
      assert.deepEqual([...titles].sort(), ['LIST-default hello', 'LIST-second hello', 'LIST-work hello'], message.text);
      assert.doesNotMatch(message.text, /could not be read/, 'an account that was only created has nothing to read');
    }
  });

  it('one that another topic has awake on another account is picked: it goes on here, and is listed once', async () => {
    const driver = flow.createDriver(defaultTopic.threadId);
    const { message } = await openSessions(defaultTopic);
    const label = driver.getKeyboardLabels(message).flat().find((entry) => entry.includes('LIST-work'));
    assert.ok(label);
    await driver.tapAndAwaitAnswer(message, driver.getButtonData(message, label));
    await driver.waitForMessage('the conversation to be resumed', (entry) => entry.message_id > message.message_id && entry.text.includes('Session resumed'));
    const picked = getSessionId(workTopic);
    assert.equal(await flow.ask(defaultTopic, 'LIST-picked go on', 'default'), picked);
    flow.assertLivesIn(picked, 'default', ['LIST-work hello"', 'LIST-picked go on"']);
    const { titles } = await openSessions(secondTopic);
    assert.deepEqual(titles, ['LIST-work hello', 'LIST-second hello', 'LIST-default hello'], 'the one used last first');
  });

  it('a store that cannot be read: its account is named, the others are listed', async () => {
    const databasePath = getOpenCodeV2DatabasePath(flow.getDataHome('second'));
    const release = flow.fake.failCalls(/^GET \/api\/session$/, 500);
    fs.renameSync(databasePath, `${databasePath}.aside`);
    fs.writeFileSync(databasePath, 'not a database at all, not a database at all');
    const { message, titles } = await openSessions(defaultTopic);
    fs.renameSync(`${databasePath}.aside`, databasePath);
    release();
    assert.deepEqual(titles, ['LIST-work hello', 'LIST-default hello']);
    assert.match(message.text, /⚠️ The conversations of «Second» could not be read\. Try again later\.$/);
  });
});
