/**
 * @description The flow `walkthroughRecordE2e.test.ts` records: General is asked for help, which the bot sends as Markdown, then a
 * question, and the fake agent answers with scripted words. Not a `*.test.ts`: it runs only under the recorder, and only on that
 * test's made-up package: it fails unless the bot it started is the package's.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { FakeTelegram, generalTopicThreadId } from '../telegramE2e/fakeTelegram';
import { TopicDriver } from '../telegramE2e/topicDriver';
import { getTelegramFlowTestTimingsEnv } from '../telegramE2e/telegramFlowTimings';
import {
  createIsolatedInstanceLayout,
  getFlowDeadlineMs,
  getFreeFixedPort,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeFakeClaudeScriptedAnswers,
  writeInstanceEnvFile,
  type IsolatedCharness,
  type IsolatedInstanceLayout,
} from '../e2e/isolatedCharness';
import { startCharnessOnInstance } from '../e2e/fallbackFlowKit';
import { fixtureFailureMessage, fixturePackageMarker, markdownHelpTitle, scriptedAnswer, scriptedQuestion, walkthroughFixtureFailsEnvName } from './walkthroughFixture';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };
const agentTimeoutMs = 60_000;

let layout: IsolatedInstanceLayout | null = null;
let charness: IsolatedCharness | null = null;
let fakeTelegram: FakeTelegram;

describe('a question in General, answered by script', () => {
  before(async () => {
    layout = createIsolatedInstanceLayout('wa-', ['api'], getFlowDeadlineMs());
    fakeTelegram = new FakeTelegram({ botUser, operator, group });
    const apiRoot = await fakeTelegram.start();
    writeFakeClaudeScriptedAnswers(layout, [{ prompt: scriptedQuestion, answer: scriptedAnswer }]);
    const schedulerPort = await getFreeFixedPort();
    writeInstanceEnvFile(layout, {
      TELEGRAM_BOT_TOKEN: '1000000001:fake-token-for-the-loopback-bot-api',
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      DATA_DIR: layout.dataDir,
      WORK_ROOT: layout.workRoot,
      TMUX_TMPDIR: layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(layout, null),
      SCHEDULER_MCP_PORT: schedulerPort.toString(),
      ...getTelegramFlowTestTimingsEnv(),
    });
  });

  after(async () => {
    await charness?.stop();
    removeIsolatedInstanceSync(layout, charness);
    await fakeTelegram?.stop();
  });

  it('asks General about every project', async () => {
    assert.ok(layout);
    charness = await startCharnessOnInstance(layout, fakeTelegram);
    const running = charness;
    const general = new TopicDriver(fakeTelegram, () => running, generalTopicThreadId, agentTimeoutMs);
    await general.sendAndAwaitReply('/help', markdownHelpTitle);
    await general.sendAndAwaitReply('/claude', 'ready in');
    fakeTelegram.pushOperatorMessage(generalTopicThreadId, scriptedQuestion);
    await general.waitForMessage('the scripted answer', (message) => message.text.includes(scriptedAnswer), agentTimeoutMs);
    assert.ok(running.output.includes(fixturePackageMarker), 'the bot that runs is the package\'s');
    assert.equal(process.env[walkthroughFixtureFailsEnvName], undefined, fixtureFailureMessage);
  });
});
