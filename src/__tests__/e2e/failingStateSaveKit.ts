/**
 * @description An internal error of the bot at a chosen moment, for a process-level flow: the instance starts with a preload that makes one
 * save of a topic's record throw. Nothing outside the process reaches the inside of a wake or a move. Used by
 * `openCodeV2LimitHeldMessageE2e.test.ts` (a wake and a move that break off) and `openCodeAccountsE2e.test.ts` (a move onto another
 * login). Matches neither runner glob.
 */

import * as fs from 'fs';
import * as path from 'path';
import { builtCliPath, type IsolatedInstanceLayout } from './isolatedCharness';
import type { InstanceLaunch } from './fallbackFlowKit';

/** What the failing save throws; the topic is told it as the reason. */
export const stateSaveError = 'the disk is full';

export interface FailingStateSave {
  /** How the instance is started. */
  launch: InstanceLaunch;
  /** The next save throws, once; every save after it works. */
  failNext: () => void;
  /** Whether the failure asked for last has happened. */
  checkHasFailed: () => boolean;
}

/** `method`: the save of `StateStore` that fails, the first one the work under test makes. */
export function createFailingStateSave(layout: IsolatedInstanceLayout, method: 'setAgent' | 'removeAgent'): FailingStateSave {
  const mark = path.join(layout.testRoot, `fail-next-${method}`);
  const preload = path.join(layout.testRoot, `fail-${method}.cjs`);
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const Module = require('node:module');
    const load = Module._load;
    let isPatched = false;
    Module._load = function (...args) {
      const loaded = load.apply(this, args);
      if (!isPatched && typeof loaded?.StateStore === 'function') {
        isPatched = true;
        const { prototype } = loaded.StateStore;
        const save = prototype[${JSON.stringify(method)}];
        prototype[${JSON.stringify(method)}] = async function (...saveArgs) {
          if (fs.existsSync(${JSON.stringify(mark)})) {
            fs.unlinkSync(${JSON.stringify(mark)});
            throw new Error(${JSON.stringify(stateSaveError)});
          }
          return save.apply(this, saveArgs);
        };
      }
      return loaded;
    };
  `);
  return {
    launch: { options: { launch: { file: process.execPath, args: ['--require', preload, builtCliPath] } } },
    failNext: () => fs.writeFileSync(mark, ''),
    checkHasFailed: () => !fs.existsSync(mark),
  };
}
