/**
 * @description The run behind the guide «Ask about all your projects at once»: General gets an agent and compares two projects.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { after, before, describe, it } from 'node:test';
import { generalTopicThreadId } from '../../__tests__/telegramE2e/fakeTelegram';
import { TopicDriver } from '../../__tests__/telegramE2e/topicDriver';
import { createIsolatedInstanceLayout, getFlowDeadlineMs } from '../../__tests__/e2e/isolatedCharness';
import { agentTimeoutMs, GuideInstance } from './guideFlowKit';

const question = 'Where do the website and mobile app handle the sign-in callback? Give me the file and function for each. Don\'t edit anything.';
/** Word for word what Claude Code answered to {@link question} in a sample folder with these two projects. */
const answer = `- **Website:** \`handleSignInCallback\` in \`website/src/routes/signIn.js:13\`, routed from \`GET /auth/callback\` at \`website/src/server.js:6\`.
- **Mobile app:** \`completeSignIn\` in \`mobile-app/src/auth/completeSignIn.js:5\`, called by the deep-link listener at \`mobile-app/src/App.jsx:8\` for \`exampleapp://signed-in?code=…\`.

Unlike the website, the mobile handler doesn't check a \`state\` value before exchanging the code.`;

describe('one question about two projects, asked in General', () => {
  let instance: GuideInstance;
  let general: TopicDriver;

  before(async () => {
    instance = new GuideInstance(createIsolatedInstanceLayout('ga-', ['website', 'mobile-app'], getFlowDeadlineMs()));
    await instance.start([{ prompt: question, answer }]);
    general = new TopicDriver(instance.fakeTelegram, instance.getCharness, generalTopicThreadId, agentTimeoutMs);
  });

  after(async () => {
    await instance.stop();
  });

  it('starts an agent in General', async () => {
    await general.sendAndAwaitReply('/claude', 'ready in');
  });

  it('answers about both projects', async () => {
    instance.fakeTelegram.pushOperatorMessage(generalTopicThreadId, question);
    await general.waitForMessage('the comparison', (message) => message.text.includes('Unlike the website'));
  });
});
