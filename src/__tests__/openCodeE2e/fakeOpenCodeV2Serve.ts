/**
 * @description The process the flows install as the bot's own `opencode` binary of OpenCode 2 (`serve --hostname … --port …`):
 * it listens where the bot told it to and forwards to the fake server the test holds (`fakeOpenCodeV2Server.ts`), so the bot
 * starts, adopts, loses and replaces a real process while the test keeps what the server holds, as a real one keeps its store.
 * It takes the password the bot gave it and no other.
 */

import * as http from 'node:http';
import { fakeStoreHeaderName } from './fakeOpenCodeV2SignIns';

/** The fake server behind this process, and the password it takes: set by the launch script the flow writes. */
export const fakeServeUpstreamEnvName = 'FAKE_OPENCODE2_URL';
export const fakeServeUpstreamPasswordEnvName = 'FAKE_OPENCODE2_PASSWORD';

function getBasicAuthorization(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`;
}

/** @param store the data home of the store this server runs on: the fake keeps what each has apart. */
export function startFakeStoreServer(port: number, upstream: URL, password: string, upstreamPassword: string, store: string): http.Server {
  const server = http.createServer((request, response) => {
    if (request.headers.authorization !== getBasicAuthorization(password)) {
      response.writeHead(401);
      response.end();
      return;
    }
    const headers = { ...request.headers, host: upstream.host, authorization: getBasicAuthorization(upstreamPassword), [fakeStoreHeaderName]: store };
    const forwarded = http.request({ host: upstream.hostname, port: upstream.port, method: request.method, path: request.url, headers, agent: false }, (answer) => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      response.flushHeaders();
      answer.pipe(response);
      answer.on('error', () => response.destroy());
    });
    forwarded.on('error', () => response.destroy());
    response.on('close', () => forwarded.destroy());
    request.pipe(forwarded);
  });
  return server.listen(port, '127.0.0.1');
}

const portArgument = process.argv[process.argv.indexOf('--port') + 1];
const upstreamUrl = process.env[fakeServeUpstreamEnvName];
if (process.argv.includes('serve') && upstreamUrl) {
  startFakeStoreServer(Number(portArgument), new URL(upstreamUrl), process.env.OPENCODE_PASSWORD ?? '', process.env[fakeServeUpstreamPasswordEnvName] ?? '', process.env.XDG_DATA_HOME ?? '');
}
