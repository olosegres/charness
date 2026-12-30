/**
 * What `bot.ts` does with the screen of `/opencode2` that no test of a module sees. The screen itself: `openCodeSwitchCommand.test.ts`
 * and `openCodeSwitchScreenPlan.test.ts`; that no menu lists the command: `modelPickerSurface.test.ts`.
 */
import { it } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';

const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');

it('/opencode2 is the bot\'s own command: its text never reaches the agent', () => {
  assert.match(botSource, /const botCommands = new Set\([^;]*'opencode2'/s);
  assert.equal(botSource.match(/^registerOpenCodeSwitchCommands\(\);/gm)?.length, 1);
  assert.equal(botSource.match(/^registerOpenCodeSwitchCallbacks\(\);/gm)?.length, 1);
});

it('what goes wrong at the start is worded in the language of General, where the screen shows it later', () => {
  assert.match(botSource, /await withOperatorLocale\(\(\) => openCodeSwitch\.carryOver\(\)\)/);
  assert.match(botSource, /void withOperatorLocale\(\(\) => openCodeSwitch\.finish\(\)\)/);
  assert.equal(botSource.match(/openCodeSwitch\.(carryOver|finish)\(\)/g)?.length, 2, 'and nowhere without it');
});
