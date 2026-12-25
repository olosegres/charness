/**
 * @description The `opencode` CLI of the flows that sign OpenCode accounts in (`openCodeAccountsE2e.test.ts`): the fake the bot
 * shells out to for everything a login does, each command acting on the sign-in folder the bot hands it (`XDG_DATA_HOME`: a named
 * login's folder, unset for OpenCode's own store under `$HOME/.local/share`):
 *
 *   • `auth login -p <provider> -m <method>` — the sign-in, as OpenCode's ChatGPT plugin runs it:
 *       – `ChatGPT Pro/Plus (headless)`: prints the device link and code, then writes the login (held while the folder carries
 *         {@link fakeSignInHoldFileName}, so a flow can catch a sign-in under way);
 *       – `ChatGPT Pro/Plus (browser)`: listens on a loopback port, prints an authorize link whose `redirect_uri` names it and
 *         `Waiting for authorization...`; a callback with the link's `state` writes the login and exits 0, any other `state` fails
 *         with `Failed to authorize: State mismatch`;
 *     the login written is an `oauth` record whose token is a JWT carrying an email and a ChatGPT plan ({@link getFakeChatGptEmail}),
 *     already expired — the bot's usage poller then never sends it anywhere (nothing leaves the machine);
 *   • `models` — the models of the providers the folder's `auth.json` signs in (none while it carries {@link fakeNoModelsFileName};
 *     while it carries {@link fakeModelsHoldFileName} the list waits, and {@link fakeModelsHeldFileName} says a list is waiting);
 *   • `serve --port <n>` — a named login's own server: a relay to the flow's {@link FakeOpenCodeServer} that logs every prompt with the
 *     login it came through (`opencode-account-routes.jsonl`: the folder's name, `store` for none);
 *   • `db path`, `--version`.
 *
 * Every `auth login` is logged (`opencode-auth-logins.jsonl`: provider, method, folder, pid). Matches neither runner glob.
 */

import * as fs from 'fs';
import * as path from 'path';
import type { IsolatedInstanceLayout } from '../e2e/isolatedCharness';

/** The log of the prompts the named logins' servers relayed. */
export const fakeOpenCodeRouteLog = 'opencode-account-routes.jsonl';
/** The log of the `auth login` runs. */
export const fakeOpenCodeAuthLoginLog = 'opencode-auth-logins.jsonl';
/** While a login folder's `opencode/` holds this file, a device sign-in into it waits before it writes the login. */
export const fakeSignInHoldFileName = 'hold-sign-in';
/** While a login folder's `opencode/` holds this file, `opencode models` lists nothing for it. */
export const fakeNoModelsFileName = 'no-models';
/** While a login folder's `opencode/` holds this file, `opencode models` waits before it lists anything for it. */
export const fakeModelsHoldFileName = 'hold-models';
/** Written beside {@link fakeModelsHoldFileName} by the `opencode models` that waits. */
export const fakeModelsHeldFileName = 'models-held';
/** The account the store's sign-ins name (a named login: its folder's name). */
export const fakeStoreAccountName = 'store';
/** The plan the fake ChatGPT sign-in carries. */
export const fakeChatGptPlan = 'plus';

/** One prompt a login's server relayed. */
export interface FakeOpenCodeRoute {
  account: string;
  url: string;
  db: string;
}

/** One `auth login` run. */
export interface FakeOpenCodeAuthLogin {
  provider: string;
  method: string;
  account: string;
  pid: number;
}

/** The email the fake ChatGPT sign-in of `account` (a folder's name, or {@link fakeStoreAccountName}) carries. */
export function getFakeChatGptEmail(account: string): string {
  return `${account}@example.test`;
}

/** The `oauth` record the fake writes for a ChatGPT sign-in of `account`: a JWT with the email and plan, expired (the CLI's twin is inlined below). */
export function buildFakeChatGptCredential(account: string): { type: 'oauth'; access: string; refresh: string; expires: number } {
  const encode = (value: object): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    'https://api.openai.com/profile': { email: getFakeChatGptEmail(account) },
    'https://api.openai.com/auth': { chatgpt_plan_type: fakeChatGptPlan, chatgpt_account_id: `acct-${account}` },
  };
  return { type: 'oauth', access: `${encode({ alg: 'none' })}.${encode(claims)}.fake-signature`, refresh: 'fake-refresh', expires: 1 };
}

export interface FakeOpenCodeLoginsOptions {
  version: string;
  /** The flow's {@link FakeOpenCodeServer}: every named login's server relays to it. */
  upstream: string;
  /** Every `provider/model` the providers serve once signed in. */
  models: readonly string[];
}

/** Write the `opencode` executable into the instance's private PATH. */
export function writeFakeOpenCodeLoginsCli(layout: IsolatedInstanceLayout, options: FakeOpenCodeLoginsOptions): void {
  const script = path.join(layout.binDir, 'opencode-logins.cjs');
  fs.writeFileSync(script, `
const { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } = require('node:fs');
const { createServer, request } = require('node:http');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const buildFakeChatGptCredential = (name) => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const claims = {
    'https://api.openai.com/profile': { email: name + '@example.test' },
    'https://api.openai.com/auth': { chatgpt_plan_type: ${JSON.stringify(fakeChatGptPlan)}, chatgpt_account_id: 'acct-' + name },
  };
  return { type: 'oauth', access: encode({ alg: 'none' }) + '.' + encode(claims) + '.fake-signature', refresh: 'fake-refresh', expires: 1 };
};
const args = process.argv.slice(2);
const dataHome = process.env.XDG_DATA_HOME || path.join(process.env.HOME, '.local', 'share');
const account = process.env.XDG_DATA_HOME ? path.basename(process.env.XDG_DATA_HOME) : ${JSON.stringify(fakeStoreAccountName)};
const authDir = path.join(dataHome, 'opencode');
const authFile = path.join(authDir, 'auth.json');
const models = ${JSON.stringify(options.models)};
const log = (name, entry) => appendFileSync(path.join(${JSON.stringify(layout.fakeLogDir)}, name), JSON.stringify(entry) + '\\n');
const readAuth = () => existsSync(authFile) ? JSON.parse(readFileSync(authFile, 'utf8')) : {};
const writeLogin = (provider) => {
  mkdirSync(authDir, { recursive: true });
  writeFileSync(authFile, JSON.stringify({ ...readAuth(), [provider]: buildFakeChatGptCredential(account) }), { mode: 0o600 });
};
if (args[0] === '--version') {
  console.log(${JSON.stringify(options.version)});
} else if (args[0] === 'models') {
  const holdFile = path.join(authDir, ${JSON.stringify(fakeModelsHoldFileName)});
  const list = () => {
    if (existsSync(holdFile)) { writeFileSync(path.join(authDir, ${JSON.stringify(fakeModelsHeldFileName)}), ''); setTimeout(list, 50); return; }
    if (existsSync(path.join(authDir, ${JSON.stringify(fakeNoModelsFileName)}))) return;
    const signedIn = Object.keys(readAuth());
    for (const model of models) if (signedIn.includes(model.split('/')[0])) console.log(model);
  };
  list();
} else if (args.join(' ') === 'db path') {
  console.log(path.join(authDir, 'opencode-custom.db'));
} else if (args[0] === 'auth' && args[1] === 'login' && args[2] === '-p' && args[4] === '-m' && args.length === 6) {
  const provider = args[3];
  const method = args[5];
  log(${JSON.stringify(fakeOpenCodeAuthLoginLog)}, { provider, method, account, pid: process.pid });
  if (method === 'ChatGPT Pro/Plus (headless)') {
    console.log('Go to: https://auth.example.test/codex/device\\nEnter code: TEST-1234');
    const finish = () => {
      if (existsSync(path.join(authDir, ${JSON.stringify(fakeSignInHoldFileName)}))) { setTimeout(finish, 100); return; }
      writeLogin(provider);
      process.exit(0);
    };
    finish();
  } else if (method === 'ChatGPT Pro/Plus (browser)') {
    const state = randomBytes(16).toString('hex');
    const server = createServer((incoming, outgoing) => {
      const url = new URL(incoming.url, 'http://localhost');
      if (url.pathname !== '/auth/callback') { outgoing.writeHead(404).end(); return; }
      if (url.searchParams.get('state') !== state || !url.searchParams.get('code')) {
        outgoing.writeHead(400).end('state mismatch');
        console.log('Failed to authorize: State mismatch');
        setTimeout(() => process.exit(1), 50);
        return;
      }
      writeLogin(provider);
      outgoing.writeHead(200).end('signed in');
      setTimeout(() => process.exit(0), 50);
    });
    server.listen(0, '127.0.0.1', () => {
      const redirect = encodeURIComponent('http://localhost:' + server.address().port + '/auth/callback');
      console.log('Go to: https://auth.example.test/oauth/authorize?response_type=code&client_id=fake&redirect_uri=' + redirect + '&state=' + state);
      console.log('Waiting for authorization...');
    });
    setTimeout(() => { console.log('Failed to authorize: Timeout waiting for the callback'); process.exit(1); }, 5 * 60 * 1000);
  } else {
    console.log('Failed to authorize: the fake knows no method ' + method);
    process.exit(2);
  }
} else if (args[0] === 'serve') {
  if (!process.env.OPENCODE_SERVER_PASSWORD) process.exit(4);
  const auth = 'Basic ' + Buffer.from(process.env.OPENCODE_SERVER_USERNAME + ':' + process.env.OPENCODE_SERVER_PASSWORD).toString('base64');
  const server = createServer((incoming, outgoing) => {
    if (incoming.headers.authorization !== auth) { outgoing.writeHead(401).end(); return; }
    if (incoming.url.includes('/prompt_async')) log(${JSON.stringify(fakeOpenCodeRouteLog)}, { account, url: incoming.url, db: process.env.OPENCODE_DB });
    const relay = request(new URL(incoming.url, ${JSON.stringify(options.upstream)}), { method: incoming.method, headers: incoming.headers }, (response) => {
      outgoing.writeHead(response.statusCode, response.headers);
      response.pipe(outgoing);
    });
    outgoing.on('close', () => relay.destroy());
    relay.on('error', () => outgoing.destroy());
    incoming.pipe(relay);
  });
  server.listen(Number(args[args.indexOf('--port') + 1]), '127.0.0.1');
} else {
  console.error('fake opencode: unsupported command: ' + args.join(' '));
  process.exit(2);
}
`);
  fs.writeFileSync(path.join(layout.binDir, 'opencode'), `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
}
