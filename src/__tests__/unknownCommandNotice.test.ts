/**
 * @description A slash command nobody takes is answered (TGC-158): the names of old commands, which the bot keeps from the agent, used to
 * end in silence. A command the bot does not own goes on to the agent, which says itself when it does not know it.
 *
 * `./reattachRecapPost.testSetup` comes first: it sets `bot.ts`'s boot-time env before the module evaluates.
 * With a real bot: `telegramCommandsE2e.test.ts` › "a command nobody knows is answered".
 *
 * Test case: N/A — Charness has no Jira tracker.
 */
import './reattachRecapPost.testSetup';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsRoutedCommand } from '../bot';
import { getUnknownCommandNotice } from '../connectors/telegram/unknownCommandNotice';
import { getKeyInLang, localeCodes, runWithLocale } from '../i18n';
import { getFunctionBody, getSourceSlice } from './botSource';

test('in every language: an unknown command is named and leads to the list of all; /unbind says which button does it now', () => {
  for (const locale of localeCodes) {
    runWithLocale(locale, () => {
      const unknown = getUnknownCommandNotice('where');
      assert.ok(unknown.includes('/where') && unknown.includes('/help'), `${locale}: ${unknown}`);
      const unbind = getUnknownCommandNotice('unbind', { isLeaveOffered: true });
      const button = getKeyInLang(locale, 'bind.leave_button');
      assert.ok(button !== undefined && unbind.includes(button) && unbind.includes('/unbind') && unbind.includes('/bind '), `${locale}: ${unbind}`);
      // The language's own words, not the English ones it falls back to.
      if (locale !== 'en') assert.notEqual(unbind, runWithLocale('en', () => getUnknownCommandNotice('unbind', { isLeaveOffered: true })), locale);
    });
  }
});

test('/unbind in a topic with no folder to leave is an unknown command like any other: /bind has no such button there', () => {
  runWithLocale('en', () => assert.equal(getUnknownCommandNotice('unbind'), 'I have no command /unbind. All commands: /help.'));
  assert.match(getFunctionBody('buildFolderPicker'), /BIND_PAGE_SIZE, checkIsLeaveOffered\(key\)\);/, 'one rule for the button and for the notice');
});

test('the names the bot keeps from the agent without having a handler for them are the retired ones: exactly these are answered so', () => {
  const kept = [...getSourceSlice('const botCommands = new Set([', ']);').matchAll(/'([^']+)'/g)].map(([, name]) => name);
  const unanswered = kept.filter((name) => name !== 'pair' && !checkIsRoutedCommand(name)).sort();
  assert.deepEqual(unanswered, ['agent', 'cancel', 'quit-all', 'stop', 'stop-all', 'stopall', 'unbind', 'where']);
});

test('wiring: such a name is answered, one for another bot of the group is not; with no agent an unknown command is named above the hint', () => {
  const body = getFunctionBody('handleSpeakerText');
  assert.match(body, /if \(botCommands\.has\(cmd\)\) \{\n(?: +\/\/[^\n]*\n)* +const unanswered = getTelegramCommand\(ctx\.message, \{ username: bot\.botInfo\?\.username \}\);\n +if \(unanswered === null \|\| !arrival\.claimHandOver\(\)\) return;\n +await state\.pushMessageId\([^\n]*\n +await replyToThread\(key, getUnknownCommandNotice\(unanswered\.name, \{ isLeaveOffered: checkIsLeaveOffered\(key\) \}\)\);\n +return;/);
  const route = getFunctionBody('deliverOperatorText');
  assert.match(route, /const unknownCommand = getTelegramCommand\(ctx\.message, \{ username: bot\.botInfo\?\.username \}\);\n +const notice = unknownCommand === null \? null : getUnknownCommandNotice\(unknownCommand\.name\);\n +const lead = notice === null \? '' : `\$\{notice\}\\n\\n`;/);
  assert.match(route, /if \(isJustAutoBound\) \{\n(?: +\/\/[^\n]*\n)* +if \(notice !== null\) await replyToThread\(key, notice\);\n +return;/, 'also when the command itself bound the topic to its folder: the welcome has the hint already');
  assert.match(route, /replyToThread\(key, `\$\{lead\}\$\{t\('thread\.no_binding'\)\}`, buildFolderPicker\(key\)\)/);
  assert.match(route, /replyToThread\(key, `\$\{lead\}\$\{t\('thread\.no_agent_with_binding', /);
});
