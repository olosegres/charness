/**
 * @description The bot's OWN OpenCode 2 server, at PROCESS level (`openCodeE2e/openCodeV2FlowKit.ts`, its server a stand-in
 * process at the managed path); the OpenCode 1 run is `openCodeRestartE2e.test.ts`. One flow, in order:
 *
 *   boot → the bot starts one server; two topics, each with a conversation
 *   → the bot is replaced in the middle of a turn (what a hot reload or an update does to it): the same server process is
 *     adopted, the answer reaches the topic
 *   → the server is killed in the middle of a turn: the bot starts another; the busy topic is told the reply is lost, the
 *     idle one nothing, and the next message reaches the same conversation
 *   → the server is killed and cannot be started again: each topic is told in one line; once it can, the next message brings
 *     it up and reaches the same conversation
 *
 * The reload by the real hot supervisor, whose nodemon kills the worker's whole process tree: `selfUpdateHotE2e.test.ts` › «A
 * worker reload of the real hot supervisor on OpenCode 2». Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { enDict } from '../i18n/en';
import { openLimitsBoard, restartCharnessWithState } from './e2e/fallbackFlowKit';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const busyThreadId = 195;
const idleThreadId = 196;
const busyFolder = 'ocv2-owned';
const idleFolder = 'ocv2-owned-idle';
const flow = new OpenCodeV2Flow({
  prefix: 'charness-ocv2srv-',
  folders: [busyFolder, idleFolder],
  isServerOwned: true,
  // One more try, then the topics are told.
  timings: { openCodeServerUpBudgetMs: 3_000 },
});
const lostReplyNotice = enDict['openCodeServer.restartedSessionRestoredNotice'];
const unavailableNotice = enDict['agent.serverUnavailableNotice'].replace('{label}', 'OpenCode');
let busy: TopicDriver;
let idle: TopicDriver;
let busySessionId = '';
let firstServerPid = 0;

/** What the topic shows that holds `fragment`, counted: a repeated line is added to the message of the first. */
function countShown(topic: TopicDriver, fragment: string): number {
  return topic.listMessages().map((message) => message.text).join('\n').split(fragment).length - 1;
}

/** The pid of the parent of `pid` (the fourth field of its stat, after the name in parentheses). */
function getParentPid(pid: number): number {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]);
}

const countServerStarts = () => flow.countLogLines('[OpenCode 2] the server (pid ');

describe('The bot\'s own OpenCode 2 server end to end: built charness, fake Bot API, a stand-in server process', () => {
  before(async () => {
    await flow.setUp();
    busy = flow.createDriver(busyThreadId);
    idle = flow.createDriver(idleThreadId);
  });

  after(() => flow.tearDown());

  it('boots, starts one server outside its own process tree, and serves two topics', async () => {
    await flow.boot();
    for (const [topic, folder] of [[busy, busyFolder], [idle, idleFolder]] as const) {
      await topic.sendAndAwaitReply(`/bind ${folder}`, `Bound to \`${folder}\``);
      await topic.sendAndAwaitReply('/opencode', 'ready in');
    }
    const idleSessionId = await flow.beginTurn(idleThreadId, 'IDLE-1 count the files');
    flow.say(idleSessionId, 'msg_i1', 'Twelve files.');
    await idle.waitForMessage('the idle topic\'s answer', (message) => message.text.includes('Twelve files.'));
    await flow.endTurn(idleSessionId);
    const pid = flow.findServerPid();
    assert.ok(pid, 'the bot runs its server');
    assert.notEqual(getParentPid(pid), flow.getCharness().pid, 'a tree kill of the bot leaves it alone');
    firstServerPid = pid;
  });

  it('a replaced bot adopts the same server in the middle of a turn', async () => {
    busySessionId = await flow.beginTurn(busyThreadId, 'WORK-1 write the parser');
    flow.storePrompt('WORK-1');
    const streamsBefore = flow.fake.requests.filter((request) => request.path === '/api/event').length;
    flow.setCharness(await restartCharnessWithState(flow.getLayout(), flow.fakeTelegram, flow.getCharness(), () => {}));
    await flow.waitFor('the new bot to listen', () => flow.fake.requests.filter((request) => request.path === '/api/event').length > streamsBefore && flow.fake.countStreams() > 0);
    // The bot may listen and not know the conversation yet: `openCodeV2Restart.test.ts` › «said while the bot takes the conversation up».
    flow.say(busySessionId, 'msg_b1', 'The parser is ');
    flow.endText(busySessionId, 'msg_b1', 'The parser is written.', 'stop');
    await busy.waitForMessage('the answer', (message) => message.text.includes('The parser is written.'));
    await flow.endTurn(busySessionId);
    assert.equal(countShown(busy, 'The parser is written.'), 1);
    assert.equal(flow.findServerPid(), firstServerPid, 'the same process');
    assert.equal(countShown(busy, lostReplyNotice), 0);
  });

  it('a server killed in a turn is replaced; the busy topic is told, the idle one is not', async () => {
    await flow.beginTurn(busyThreadId, 'WORK-2 write the lexer');
    const idleMessagesBefore = idle.listMessages().length;
    flow.killServer(firstServerPid);
    await busy.waitForMessage('the lost-reply notice', (message) => message.text.includes(lostReplyNotice));
    const pid = flow.findServerPid();
    assert.ok(pid && pid !== firstServerPid, 'another process serves');
    assert.equal(await flow.sendPrompt(busyThreadId, 'WORK-3 and then the tests'), busySessionId);
    flow.deliver(busySessionId, 'WORK-3');
    flow.say(busySessionId, 'msg_b3', 'Writing the tests.');
    await busy.waitForMessage('the answer of the next message', (message) => message.text.includes('Writing the tests.'));
    await flow.endTurn(busySessionId);
    await openLimitsBoard(flow.fakeTelegram, idle, idleThreadId);
    assert.equal(countShown(busy, lostReplyNotice), 1);
    // The `/limits` command's board is the one new message.
    assert.equal(idle.listMessages().length, idleMessagesBefore + 1);
    assert.equal(countShown(busy, unavailableNotice) + countShown(idle, unavailableNotice), 0);
  });

  it('a server that cannot be started again: one line in each topic; once it can, the next message reaches the same conversation', async () => {
    const pid = flow.findServerPid();
    assert.ok(pid);
    // Its program file stays: a lost one is downloaded again, which `openCodeSwitchTroubleE2e.test.ts` covers.
    flow.breakServer();
    flow.killServer(pid);
    for (const topic of [busy, idle]) await topic.waitForMessage('the unavailable line', (message) => message.text.includes(unavailableNotice));
    assert.equal(countShown(busy, unavailableNotice), 1);
    assert.equal(countShown(idle, unavailableNotice), 1);

    flow.mendServer();
    assert.equal(await flow.sendPrompt(busyThreadId, 'WORK-4 are you there'), busySessionId);
    assert.ok(flow.findServerPid(), 'the server is up again');
    flow.deliver(busySessionId, 'WORK-4');
    flow.say(busySessionId, 'msg_b4', 'Here again.');
    await busy.waitForMessage('the answer', (message) => message.text.includes('Here again.'));
    await flow.endTurn(busySessionId);
    assert.deepEqual(flow.listSessionIds(busyFolder), [busySessionId], 'no new conversation');
    assert.ok(countServerStarts() >= 2, 'the bot logged each death');
  });
});
