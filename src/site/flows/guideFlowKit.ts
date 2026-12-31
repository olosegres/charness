/**
 * @description What the flows behind the guides' pictures share: made-up names, and an instance of the bot on the fake Bot API with a
 * fake agent that answers word for word what a real agent answered to the same prompts. Recorded by `yarn walkthrough record`.
 */
import { execFileSync } from 'child_process';
import * as path from 'path';
import { FakeTelegram } from '../../__tests__/telegramE2e/fakeTelegram';
import { TopicDriver } from '../../__tests__/telegramE2e/topicDriver';
import { getTelegramFlowTestTimingsEnv } from '../../__tests__/telegramE2e/telegramFlowTimings';
import {
  getFreeFixedPort,
  getUnservedPort,
  removeIsolatedInstanceSync,
  writeFakeClaudeLauncher,
  writeFakeClaudeScriptedAnswers,
  writeInstanceEnvFile,
  type IsolatedCharness,
  type IsolatedInstanceLayout,
} from '../../__tests__/e2e/isolatedCharness';
import { startCharnessOnInstance } from '../../__tests__/e2e/fallbackFlowKit';
import type { FakeClaudeScriptedAnswer } from '../../__tests__/jiraE2e/fakeClaudeContract';

const group = { id: -1001111111111, title: 'ExampleGroup' };
const operator = { id: 424242, is_bot: false, first_name: 'Operator' };
const botUser = { id: 7000000001, is_bot: true, first_name: 'Fake bot', username: 'fake_charness_bot' };

/** A fake `claude` starts through `tsx`, which takes a while on a busy machine. */
export const agentTimeoutMs = 60_000;

/** One instance of the bot, for one flow. */
export class GuideInstance {
  readonly fakeTelegram = new FakeTelegram({ botUser, operator, group });
  private running: IsolatedCharness | null = null;

  constructor(readonly layout: IsolatedInstanceLayout) {}

  readonly getCharness = (): IsolatedCharness => {
    if (!this.running) throw new Error('the bot is not started yet');
    return this.running;
  };

  /** The bot was started again by the flow (its state edited in between). */
  replaceCharness(charness: IsolatedCharness): void {
    this.running = charness;
  }

  async start(answers: readonly FakeClaudeScriptedAnswer[]): Promise<void> {
    const apiRoot = await this.fakeTelegram.start();
    writeFakeClaudeScriptedAnswers(this.layout, answers);
    writeInstanceEnvFile(this.layout, {
      TELEGRAM_BOT_TOKEN: '1000000001:fake-token-for-the-loopback-bot-api',
      TELEGRAM_API_ROOT: apiRoot,
      ALLOWED_GROUP_ID: group.id.toString(),
      CHAT_MODE: 'group',
      TZ: 'UTC',
      DATA_DIR: this.layout.dataDir,
      WORK_ROOT: this.layout.workRoot,
      TMUX_TMPDIR: this.layout.tmuxTmpDir,
      CLAUDE_BIN: writeFakeClaudeLauncher(this.layout, null),
      OPENCODE_URL: `http://127.0.0.1:${await getUnservedPort()}`,
      SCHEDULER_MCP_PORT: (await getFreeFixedPort()).toString(),
      ...getTelegramFlowTestTimingsEnv(),
    });
    this.running = await startCharnessOnInstance(this.layout, this.fakeTelegram);
  }

  /** The operator creates a topic named after `projectFolder`, a git repository; resolves once the bot has bound it by itself. */
  async openProjectTopic(projectFolder: string): Promise<{ threadId: number; topic: TopicDriver }> {
    execFileSync('git', ['init', '--quiet', '--initial-branch=main', path.join(this.layout.workRoot, projectFolder)]);
    const threadId = this.fakeTelegram.pushTopicCreated(projectFolder);
    const topic = new TopicDriver(this.fakeTelegram, this.getCharness, threadId, agentTimeoutMs);
    await topic.waitForMessage('the welcome of the bound topic', (message) => message.text.includes('Auto-bound'));
    return { threadId, topic };
  }

  async stop(): Promise<void> {
    await this.running?.stop();
    removeIsolatedInstanceSync(this.layout, this.running);
    await this.fakeTelegram.stop();
  }
}
