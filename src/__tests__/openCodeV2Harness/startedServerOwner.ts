/**
 * @description A process that starts a harness server and then only waits, for `serverLifecycle.test.ts` to kill: argv is the
 * binary; it prints the store's root once the server is up. Matches neither runner glob.
 */

import { startOpenCodeV2Server } from './server';

void startOpenCodeV2Server({ binaryPath: process.argv[2] }).then((server) => console.log(server.root));
