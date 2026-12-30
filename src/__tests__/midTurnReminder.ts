/**
 * @description The bot's reminder of a message a running turn took in, as a test recognises it among the prompts the agent was written:
 * in either wording. Not a test file.
 */

import { midTurnAnswerCheckPrompt, midTurnAnswerReminderPrompt } from '../utils/midTurnAnswerWatch';

export function checkIsMidTurnReminder(promptText: string): boolean {
  return promptText.includes(midTurnAnswerReminderPrompt) || promptText.includes(midTurnAnswerCheckPrompt);
}
