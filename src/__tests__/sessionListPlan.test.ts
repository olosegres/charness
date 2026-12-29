/**
 * @description `/sessions`: the list a person reads and the button of each conversation (`utils/sessionListPlan.ts`). The tap and the
 * number typed instead of it: `generalAgentE2e.test.ts` › the conversations of the root folder.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runWithLocale, t } from '../i18n';
import type { AgentSession } from '../types';
import { buildSessionList, formatNoSessions } from '../utils/sessionListPlan';

const now = Date.UTC(2026, 0, 15, 12);
const minuteMs = 60 * 1000;
/** The longest title the text shows; with ten conversations a longer one would make the message fill a phone. */
const lineTitleMaxChars = 40;
/** What a phone's screen (390 px wide) shows of a button before cutting it. */
const phoneButtonMaxChars = 36;

function createSession(title: string, ageMinutes: number, id: string = 'session-id'): AgentSession {
  const updatedAt = new Date(now - ageMinutes * minuteMs);
  return { id, title, createdAt: updatedAt, updatedAt };
}

test('one conversation: the footer asks for its number, not for a range from 1 to 1', () => {
  const list = buildSessionList({ sessions: [createSession('Fix the header', 0)], unreadAccounts: [] }, 'Claude Code', now, t);
  assert.equal(list.text, 'Sessions to resume (Claude Code):\n1. Fix the header (just now)\n\nSend 1 to resume · 0 to exit');
  assert.deepEqual(list.buttons, [{ text: '1. Fix the header', data: 'resume_0' }]);
});

test('several conversations: the footer names the range, every button carries the number of its line', () => {
  const list = buildSessionList({ sessions: [createSession('First', 5), createSession('Second', 3 * 60), createSession('', 2 * 24 * 60, 'untitled-id')], unreadAccounts: [] }, 'OpenCode', now, t);
  assert.deepEqual(list.text.split('\n').slice(1), ['1. First (5 min ago)', '2. Second (3 h ago)', '3. untitled-id (2 d ago)', '', 'Send 1–3 to resume · 0 to exit']);
  assert.deepEqual(list.buttons.map((button) => button.text), ['1. First', '2. Second', '3. untitled-id']);
  assert.deepEqual(list.buttons.map((button) => button.data), ['resume_0', 'resume_1', 'resume_2']);
});

test('a long title fits a phone\'s button and says that it goes on; the list shows more of it', () => {
  const title = 'Посмотри проекты и скажи, какие из них давно не обновлялись, что в них сломано и с чего лучше начать';
  const list = buildSessionList({ sessions: [createSession(title, 0)], unreadAccounts: [] }, 'Claude Code', now, t);
  assert.ok([...list.buttons[0].text].length <= phoneButtonMaxChars, list.buttons[0].text);
  assert.match(list.buttons[0].text, /^1\. Посмотри проекты.*…$/);
  assert.equal(list.text.split('\n')[1], `1. ${title.slice(0, lineTitleMaxChars - 1)}… (just now)`);
});

test('the times are in the topic\'s language', () => {
  const list = runWithLocale('ru', () => buildSessionList({ sessions: [createSession('Шапка', 0), createSession('Подвал', 5)], unreadAccounts: [] }, 'Claude Code', now, t));
  assert.match(list.text, /1\. Шапка \(только что\)\n2\. Подвал \(5 мин назад\)/);
});

test('an account whose conversations could not be read is named under the list, and when there is nothing to list', () => {
  const unreadLine = '⚠️ The conversations of «Work» could not be read. Try again later.';
  const list = buildSessionList({ sessions: [createSession('First', 5)], unreadAccounts: ['Work'] }, 'OpenCode', now, t);
  assert.ok(list.text.endsWith(`Send 1 to resume · 0 to exit\n\n${unreadLine}`), list.text);
  assert.equal(formatNoSessions(['Work'], t), `No resumable sessions in this folder in the accounts that could be read.\n\n${unreadLine}`, 'not that there are none');
  assert.equal(formatNoSessions([], t), 'No resumable sessions in this folder.');
});
