/**
 * @description Makes the stand-in the Claude Code of this process. The bot reads where `claude` is once, as its modules load, so a
 * test file imports this ahead of everything of the bot's; `getClaudeBinary()` tells whether it did.
 *
 * Matches neither runner glob.
 */

import * as path from 'node:path';

process.env.CLAUDE_BIN = path.join(__dirname, 'claude');
