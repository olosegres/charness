/**
 * @description Where a change of the OpenCode version stands, for a process-level flow: the instance starts with a preload that hands
 * the bot's hold (`openCodeHold.ts`) what the flow says, at once when the bot starts and at every change of it. Nothing in the bot hands
 * it over by itself yet, and nothing outside the process reaches it. Matches neither runner glob.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import type { InstanceLaunch } from '../e2e/fallbackFlowKit';
import { builtCliPath, type IsolatedInstanceLayout } from '../e2e/isolatedCharness';
import type { OpenCodeHoldView } from '../../openCodeHold';

/** How often the instance looks for a change of the view. */
const viewPollMs = 20;
const viewLogLine = '[flow] the hold was told';

export interface OpenCodeHoldViewControl {
  /** How the instance is started. */
  launch: InstanceLaunch;
  /**
   * What the bot is told from now on; before a start: what it starts with. `handOnAtMost`: it hands on so many kept prompts from here and
   * stops ahead of the next one, for a kill between two.
   */
  set: (view: OpenCodeHoldView, options?: { handOnAtMost?: number }) => void;
  /** Whether the bot whose output this is was told what was set last. */
  checkIsTold: (output: string) => boolean;
}

export function createOpenCodeHoldViewControl(layout: IsolatedInstanceLayout): OpenCodeHoldViewControl {
  const viewFile = path.join(layout.testRoot, 'open-code-hold-view.json');
  const preload = path.join(layout.testRoot, 'open-code-hold-view.cjs');
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    const Module = require('node:module');
    const load = Module._load;
    const viewFile = ${JSON.stringify(viewFile)};
    let isPatched = false;
    Module._load = function (...args) {
      const loaded = load.apply(this, args);
      if (!isPatched && typeof loaded?.createOpenCodeHold === 'function') {
        isPatched = true;
        const create = loaded.createOpenCodeHold;
        loaded.createOpenCodeHold = (ports) => {
          let left = Infinity;
          const deliver = async (...prompt) => {
            while (left <= 0) await new Promise((resolve) => setTimeout(resolve, ${viewPollMs}));
            left -= 1;
            return ports.deliver(...prompt);
          };
          const hold = create({ ...ports, deliver });
          let told = '';
          let isAsked = false;
          const tell = () => {
            const text = fs.existsSync(viewFile) ? fs.readFileSync(viewFile, 'utf8') : '';
            if (text === told) return;
            told = text;
            const { serial, view, handOnAtMost } = JSON.parse(text);
            left = handOnAtMost ?? Infinity;
            hold.setView(view);
            console.log(${JSON.stringify(viewLogLine)} + ' ' + serial + '.');
          };
          // The hold reads the bot's state, which is there by the bot's first question: told ahead of that one's answer, then as it changes.
          setInterval(() => { if (isAsked) tell(); }, ${viewPollMs}).unref();
          return Object.fromEntries(Object.entries(hold).map(([name, method]) => [name, (...methodArgs) => {
            isAsked = true;
            tell();
            return method(...methodArgs);
          }]));
        };
      }
      return loaded;
    };
  `);
  let serial = 0;
  return {
    launch: { options: { launch: { file: process.execPath, args: ['--require', preload, builtCliPath] } } },
    set: (view, { handOnAtMost } = {}) => {
      serial += 1;
      // Put in place whole: the instance may read it at any moment.
      fs.writeFileSync(`${viewFile}.next`, JSON.stringify({ serial, view, handOnAtMost }));
      fs.renameSync(`${viewFile}.next`, viewFile);
    },
    checkIsTold: (output) => output.includes(`${viewLogLine} ${serial}.`),
  };
}
