/**
 * @description The run behind the guide «Keep working when a Claude limit runs out»: a second account is signed in, the first one hits its
 * limit in the middle of a task, and the topic finishes the task on the second.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import * as path from 'path';
import type { TopicDriver } from '../../__tests__/telegramE2e/topicDriver';
import { createIsolatedInstanceLayout, getFlowDeadlineMs } from '../../__tests__/e2e/isolatedCharness';
import { restartCharnessWithState } from '../../__tests__/e2e/fallbackFlowKit';
import { formatUtcResetClock } from '../../__tests__/e2e/limitFlowKit';
import { writeIntoRunningInstance } from '../../__tests__/e2e/runningInstanceWriteKit';
import { fakeClaudeApiErrorOnceFileName } from '../../__tests__/jiraE2e/fakeClaudeContract';
import { dataDirFs } from '../../dataDirFs';
import { enDict } from '../../i18n/en';
import { createClaudeProfileLayout } from '../../utils/claudeProfiles';
import { agentTimeoutMs, GuideInstance } from './guideFlowKit';

const projectFolder = 'invoices';
const secondAccount = { id: 'work', label: 'Work' };
const msPerHour = 60 * 60 * 1000;
const resetsAtMs = (Math.ceil(Date.now() / msPerHour) + 2) * msPerHour;
const request = 'Invoices with a discount charge too much tax: tax should be on the discounted price. Fix it and add a test.';
/** Word for word what Claude Code answered to the bot's «continue» after {@link request} had been cut off in the middle of the work. */
const answer = `Tax is now calculated on the discounted price, in \`src/invoiceTotal.js:4\`. For example, €10.00 with a 10% discount and 20% tax now totals €10.80 instead of €11.00.

I added a test for that case in \`test/invoiceTotal.test.js\`. It failed before the fix, and all 3 tests pass now. Nothing is committed yet.`;

describe('a limit in the middle of a task, and a second account', () => {
  let instance: GuideInstance;
  let topic: TopicDriver;
  let threadId = 0;

  before(async () => {
    instance = new GuideInstance(createIsolatedInstanceLayout('gl-', [projectFolder], getFlowDeadlineMs()));
    await instance.start([{ prompt: enDict['apiRetry.continueNudge'], answer }]);
    // A sign-in needs the real CLI: the second account's folder and record are seeded instead.
    const { layout, fakeTelegram } = instance;
    writeIntoRunningInstance(layout, () => createClaudeProfileLayout({ dataDir: layout.dataDir, name: secondAccount.id, homeClaudeDir: path.join(layout.instanceHome, '.claude') }));
    instance.replaceCharness(await restartCharnessWithState(layout, fakeTelegram, instance.getCharness(), (persisted) => {
      persisted.claudeProfiles = {
        ...persisted.claudeProfiles,
        [secondAccount.id]: { createdAt: new Date().toISOString(), label: secondAccount.label, loggedIn: true, email: 'work@example.com', subscriptionType: 'max' },
      };
    }));
  });

  after(async () => {
    await instance.stop();
  });

  it('fills the list with both accounts, the switch on by default, and starts Claude Code', async () => {
    ({ threadId, topic } = await instance.openProjectTopic(projectFolder));
    const setup = await topic.sendAndAwaitReply('/limits_autoswitch', 'Automatic switching on a usage limit');
    assert.ok(topic.getKeyboardLabels(setup).flat().includes('🔁 Auto switch: ON'), 'nobody switched it on: ON is the default');
    await topic.tapAndAwaitAnswer(setup, topic.getButtonData(setup, enDict['limits.rebuildButton']));
    await instance.getCharness().waitFor('both accounts in the list', agentTimeoutMs, () => topic.getKeyboardLabels(setup).flat().includes(`2. Claude · ${secondAccount.label}`));
    await topic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('hits the limit and finishes on the second account', async () => {
    dataDirFs.writeFileSync(path.join(instance.layout.fakeStateDir, fakeClaudeApiErrorOnceFileName), `You've hit your session limit · resets ${formatUtcResetClock(resetsAtMs)}`);
    instance.fakeTelegram.pushOperatorMessage(threadId, request);
    await topic.waitForMessage('the switch notice', (message) => message.text.includes(`continues on «${secondAccount.label}»`));
    await topic.waitForMessage('the finished work', (message) => message.text.includes('all 3 tests pass now'));
  });

  it('shows where each account stands', async () => {
    await topic.sendAndAwaitReply('/limits', 'Choose the active model');
  });
});
