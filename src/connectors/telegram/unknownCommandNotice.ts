/** @description What the bot says to a slash command nobody takes: not its own (any more), and no agent there to know it. */

import { t } from '../../i18n';

/** Folded into the `/bind` picker, whose button this is. */
const retiredUnbindName = 'unbind';

export function getUnknownCommandNotice(name: string): string {
  if (name.toLowerCase() === retiredUnbindName) return t('command.unbindRetiredNotice', { button: t('bind.leave_button') });
  return t('command.unknownNotice', { name });
}
