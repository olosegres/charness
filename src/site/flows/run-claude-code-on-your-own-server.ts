/**
 * @description The run behind the guide «Run Claude Code on your own server and drive it from your phone»: a topic named after a
 * project folder is bound by itself, an agent starts in it and changes a page.
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import { after, before, describe, it } from 'node:test';
import type { TopicDriver } from '../../__tests__/telegramE2e/topicDriver';
import { createIsolatedInstanceLayout, getFlowDeadlineMs } from '../../__tests__/e2e/isolatedCharness';
import { GuideInstance } from './guideFlowKit';

const projectFolder = 'bakery-site';
const request = 'The contact page doesn\'t say when we\'re open. Add the hours: Tuesday to Sunday, 8:00 to 18:00.';
/** Word for word what Claude Code answered to {@link request} in a sample project. */
const answer = 'The contact page now has an "Opening hours" section below the address: "Tuesday to Sunday, 8:00 to 18:00". The change is in `contact.html:9` and isn\'t committed yet.';

describe('a project on the server, driven from a topic', () => {
  let instance: GuideInstance;
  let topic: TopicDriver;
  let threadId = 0;

  before(async () => {
    instance = new GuideInstance(createIsolatedInstanceLayout('gs-', [projectFolder], getFlowDeadlineMs()));
    await instance.start([{ prompt: request, answer }]);
  });

  after(async () => {
    await instance.stop();
  });

  it('binds a topic named after the folder and starts Claude Code there', async () => {
    ({ threadId, topic } = await instance.openProjectTopic(projectFolder));
    await topic.sendAndAwaitReply('/claude', 'ready in');
  });

  it('does the work and reports it', async () => {
    instance.fakeTelegram.pushOperatorMessage(threadId, request);
    await topic.waitForMessage('the report', (message) => message.text.includes('Opening hours'));
  });
});
