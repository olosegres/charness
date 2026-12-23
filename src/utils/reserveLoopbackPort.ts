import { createServer } from 'node:net';

/** @description A loopback port nothing listens on now, for a server about to be started on it. */
export function reserveLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => typeof address === 'object' && address !== null ? resolve(address.port) : reject(new Error('No OpenCode port')));
    });
  });
}
