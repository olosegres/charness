/**
 * @description Stand-ins for the OpenCode 2 binary, for the tests of the harness's own lifecycle (they need no pinned binary):
 * a small Node script written to a temp folder that does on `serve` only what its mode says.
 *
 * Matches neither runner glob.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * @name FakeServeMode
 * @description `exits`: ends at once with an error; `refusesEvents`: listens, answers every request with a 500; `serves`: listens,
 * streams `/api/event` for ever, and has started a daemon in a session of its own (as the real server's PTY host is).
 */
export type FakeServeMode = 'exits' | 'refusesEvents' | 'serves';

const scripts: Record<FakeServeMode, string> = {
  exits: 'console.error("a plugin broke the start"); process.exit(3);',
  refusesEvents: 'listen((request, response) => { response.writeHead(500); response.end(); });',
  serves: `
    require('node:child_process').spawn('sleep', ['600'], { detached: true, stdio: 'ignore' }).unref();
    listen((request, response) => {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: {"type":"server.connected","data":{}}\\n\\n');
    });`,
};

/** @description Write the stand-in binary of `mode` into `directory`; returns its path. */
export function writeFakeServeBinary(directory: string, mode: FakeServeMode): string {
  const binaryPath = path.join(directory, `opencode-${mode}`);
  fs.writeFileSync(binaryPath, `#!/usr/bin/env node
const listen = (handler) => {
  const server = require('node:http').createServer(handler);
  server.listen(0, '127.0.0.1', () => console.log('server listening on http://127.0.0.1:' + server.address().port));
};
${scripts[mode]}
`, { mode: 0o755 });
  return binaryPath;
}
