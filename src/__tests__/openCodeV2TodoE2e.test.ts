/**
 * @description Mid-turn delivery of the project board to the agent of a topic on OpenCode 2, at PROCESS level
 * (`openCodeE2e/openCodeV2FlowKit.ts`), with the fake `claude` (`jiraE2e/fakeClaude.ts`) in a second topic whose folder is
 * another checkout of the same git repository; the OpenCode 1 run is `todoOpenCodeE2e.test.ts`. One flow, in order:
 *
 *   boot → X runs OpenCode and has had its first prompt; Y runs Claude
 *   → Y publishes while X is idle: nothing is sent to X — a peer's change never starts a turn
 *   → a turn of X runs: ONE note waits for its next step (it starts no turn of its own), no repeat; a second change that
 *     arrives while X streams leaves its reply ONE message
 *
 * Nothing leaves the machine.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { readJsonLines } from './e2e/isolatedCharness';
import { fakeClaudeLogFileNames } from './jiraE2e/fakeClaudeContract';
import { OpenCodeV2Flow } from './openCodeE2e/openCodeV2FlowKit';
import type { TopicDriver } from './telegramE2e/topicDriver';

const topicX = { threadId: 184, folder: 'ocv2-repo-x' };
const topicY = { threadId: 185, folder: 'ocv2-repo-y' };
const turnTimeoutMs = 60 * 1000;
/** The reminder poll that also hands busy sessions the board's changes (production: 10 s). */
const pollMs = 500;
/** Long enough for several polls: the window in which a wrong send would have happened (an absence is checked). */
const severalPollsMs = 4 * pollMs;
/** What a busy OpenCode agent reads when the board changed (`bot.ts` `todoMidTurnNoticeText`). */
const midTurnNoticeMarker = '[Todo] Other topics of your project changed their lists while you work.';

/** One repository, two checkouts: X's folder a clone of Y's. */
const flow = new OpenCodeV2Flow({
  prefix: 'charness-ocv2todo-',
  folders: [topicX.folder, topicY.folder],
  timings: { todoReminderPollMs: pollMs },
  prepare: (layout) => {
    const runGit = (cwd: string, ...args: string[]): void => {
      execFileSync('git', ['-c', 'user.email=test@example.com', '-c', 'user.name=Test', '-c', 'init.defaultBranch=main', ...args], { cwd, stdio: 'ignore' });
    };
    const repoY = path.join(layout.workRoot, topicY.folder);
    runGit(repoY, 'init', '-q');
    fs.writeFileSync(path.join(repoY, 'README.md'), '# repo\n');
    runGit(repoY, 'add', '.');
    runGit(repoY, 'commit', '-q', '-m', 'first');
    runGit(layout.workRoot, 'clone', '-q', repoY, path.join(layout.workRoot, topicX.folder));
  },
});

let driverX: TopicDriver;
let driverY: TopicDriver;
let sessionId = '';

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const listPromptsOfX = () => flow.listPrompts().filter((prompt) => prompt.sessionId === sessionId);

describe('Mid-turn board delivery on OpenCode 2: built charness, fake Bot API, fake OpenCode 2, fake claude', () => {
  before(async () => {
    await flow.setUp();
    driverX = flow.createDriver(topicX.threadId);
    driverY = flow.createDriver(topicY.threadId);
  });

  after(() => flow.tearDown());

  it('boots; X runs OpenCode and has had its first prompt; Y runs Claude', async () => {
    await flow.boot();
    await driverX.sendAndAwaitReply(`/bind ${topicX.folder}`, `Bound to \`${topicX.folder}\``);
    await driverX.sendAndAwaitReply('/opencode', 'ready in');
    sessionId = await flow.beginTurn(topicX.threadId, 'STEER-1 look at the parser');
    flow.say(sessionId, 'msg_x_1', 'Looked at it.');
    await flow.endTurn(sessionId);
    await driverY.sendAndAwaitReply(`/bind ${topicY.folder}`, `Bound to \`${topicY.folder}\``);
    await driverY.sendAndAwaitReply('/claude', 'ready in');
  });

  it('Y publishes while X is idle: nothing is sent to X', async () => {
    const promptsBefore = listPromptsOfX().length;
    flow.fakeTelegram.pushOperatorMessage(topicY.threadId, 'TODO-41 [todo:inWork:Shared change]');
    await flow.getCharness().waitFor('Y\'s todo_update', turnTimeoutMs, () =>
      readJsonLines<{ tool: string; issueKey: string }>(path.join(flow.getLayout().fakeLogDir, fakeClaudeLogFileNames.toolCalls)).some((call) => call.tool === 'todo_update' && call.issueKey === 'TODO-41'));
    // An absence: several polls pass, in which a send to an idle conversation would have happened.
    await sleep(severalPollsMs);
    assert.equal(listPromptsOfX().length, promptsBefore);
  });

  it('a turn of X runs: ONE note waits for its next step; text streamed around a second one stays one message', async () => {
    const promptsBefore = listPromptsOfX().length;
    flow.startTurn(sessionId);
    await flow.getCharness().waitFor('the mid-turn note to X', turnTimeoutMs, () => listPromptsOfX().length > promptsBefore);
    const [note] = listPromptsOfX().slice(promptsBefore);
    assert.equal(note.isResumed, false, 'a note starts no turn');
    assert.ok(note.text.startsWith(midTurnNoticeMarker), note.text);
    assert.match(note.text, /\[Project board — changes since \d\d:\d\d\]\n#topic 185 \(ocv2-repo-y\) — [^\n]*\n {2}▶ Shared change — since \d\d:\d\d/);
    await sleep(severalPollsMs);
    assert.equal(listPromptsOfX().length, promptsBefore + 1, 'seen once sent: no repeat while X still works');

    flow.say(sessionId, 'msg_x_2', 'Alpha part one. ');
    await driverX.waitForMessage('the first part of X\'s reply', (message) => message.text.includes('Alpha part one.'));
    flow.fakeTelegram.pushOperatorMessage(topicY.threadId, 'TODO-42 [todo:queued:Second change]');
    await flow.getCharness().waitFor('the second note to X', turnTimeoutMs, () => listPromptsOfX().some((prompt) => prompt.text.includes('Second change')));
    flow.say(sessionId, 'msg_x_2', 'Beta part two.');
    await flow.endTurn(sessionId);
    const whole = await driverX.waitForMessage('X\'s reply whole', (message) => message.text.includes('Alpha part one. Beta part two.'));
    assert.deepEqual(flow.fakeTelegram.listBotMessages(topicX.threadId).filter((message) => message.text.includes('Beta part two.')).map((message) => message.message_id), [whole.message_id]);
  });
});
