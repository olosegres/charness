/**
 * @description The Charness plugin in a live test: a folder installed the way the bot installs its copy, builds that differ,
 * break or fail on purpose, and the plugin's RPC. The plugin under test is the BUILT one (`dist/opencodePlugin`): run
 * `yarn build` first.
 *
 * Matches neither runner glob.
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getBuildFileNames, getBuildHash } from '../../opencodePlugin/buildHash';
import { charnessRpcId, type PingResult } from '../../opencodePlugin/rpc';
import { installOpenCodePlugin, shippedOpenCodePluginDirectory, type OpenCodePluginInstall } from '../../utils/installOpenCodePlugin';
import { getLocationQuery, type OpenCodeV2Response, type OpenCodeV2Server } from './server';

export interface PluginFolder {
  /** What a server's `plugins` config names. */
  directory: string;
  /** The hash of the build the package ships. */
  shippedBuildHash: string;
  /** Install the shipped build with `changes` made to it: file name → new text from the shipped one. */
  install(changes?: Record<string, (shipped: string) => string>): OpenCodePluginInstall;
  /** Install a build that differs from the shipped one only in `label`. */
  installLabelled(label: string): OpenCodePluginInstall;
  remove(): void;
}

/** @description A fresh plugin folder holding the shipped build. */
export function createPluginFolder(): PluginFolder {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'charness-plugin-')));
  const directory = path.join(root, 'plugin');
  const source = path.join(root, 'source');
  const install = (changes: Record<string, (shipped: string) => string> = {}) => {
    fs.rmSync(source, { recursive: true, force: true });
    fs.mkdirSync(source);
    for (const name of getBuildFileNames(shippedOpenCodePluginDirectory)) {
      const shipped = fs.readFileSync(path.join(shippedOpenCodePluginDirectory, name), 'utf8');
      fs.writeFileSync(path.join(source, name), changes[name]?.(shipped) ?? shipped);
    }
    return installOpenCodePlugin({ sourceDirectory: source, targetDirectory: directory });
  };
  install();
  return {
    directory,
    shippedBuildHash: getBuildHash(shippedOpenCodePluginDirectory),
    install,
    installLabelled: (label) => install({ 'plugin.js': (shipped) => `${shipped}\n// ${label}\n` }),
    remove: () => fs.rmSync(root, { recursive: true, force: true }),
  };
}

export interface RpcAnswer<T> {
  output?: T;
  response: OpenCodeV2Response<unknown>;
}

/** @description Call one method of the plugin at a folder of the server. */
export async function callCharnessRpc<T>(server: Pick<OpenCodeV2Server, 'request'>, directory: string, method: string, input: object = {}): Promise<RpcAnswer<T>> {
  const response = await server.request<{ output?: T }>('POST', `/api/rpc/${charnessRpcId}/${method}?${getLocationQuery(directory)}`, { input });
  return { output: response.status === 200 ? response.json?.output : undefined, response };
}

const pollMs = 50;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** @description `ping` until `isWanted` says yes; fails with the last answer after `timeoutMs`. */
export async function waitForPing(server: OpenCodeV2Server, directory: string, isWanted: (ping: PingResult) => boolean, timeoutMs = 5000): Promise<PingResult> {
  const deadline = Date.now() + timeoutMs;
  let answer = await callCharnessRpc<PingResult>(server, directory, 'ping');
  while (!(answer.output && isWanted(answer.output))) {
    if (Date.now() >= deadline) throw new Error(`no wanted ping within ${timeoutMs} ms: ${answer.response.status} ${answer.response.text.slice(0, 300)}`);
    await sleep(pollMs);
    answer = await callCharnessRpc<PingResult>(server, directory, 'ping');
  }
  return answer.output;
}

export interface PluginListing {
  id?: string;
  source: { type: string; path?: string };
  state: { status: string; error?: string };
}

/** @description The plugins of a folder that are not OpenCode's own. */
export async function listAddedPlugins(server: OpenCodeV2Server, directory: string): Promise<PluginListing[]> {
  const listed = await server.request<{ data: PluginListing[] }>('GET', `/api/plugin?${getLocationQuery(directory)}`);
  if (!listed.json) throw new Error(`GET /api/plugin answered ${listed.status}: ${listed.text.slice(0, 300)}`);
  return listed.json.data.filter((plugin) => plugin.source.type !== 'builtin');
}
