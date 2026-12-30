/**
 * @description What the screen of `/opencode2` says and offers in every state of the switch (`utils/openCodeSwitchScreenPlan.ts`).
 * What a tap does: `openCodeSwitchCommand.test.ts`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { OpenCodeSwitchFailure, OpenCodeSwitchProblem, OpenCodeSwitchStatus } from '../opencodeSwitch/switchTypes';
import { makeTelegramKey } from '../connectors/telegram/sessionKeyCodec';
import { buildOpenCodeSwitchScreen, openCodeSwitchCallbacks, type OpenCodeSwitchScreenInput } from '../utils/openCodeSwitchScreenPlan';

const shop = makeTelegramKey(-1001111111111, 11);
const work = { name: 'Work', providerName: 'OpenAI' };
const second = { name: 'Second', providerName: 'OpenAI' };
const noWayBack = 'There is no way back to OpenCode 1.';
const topicsLine = 'Every OpenCode topic goes on in a new conversation, and its agent gets a summary of the last one. Claude topics stay as they are.';
const nothingInSetup: OpenCodeSwitchStatus['setup'] = { isRunning: false, failure: null, isRestartNeeded: false, silentAccounts: [], openKeys: [] };

type StatusChange = Partial<Omit<OpenCodeSwitchStatus, 'setup' | 'leftover'>> & { setup?: Partial<OpenCodeSwitchStatus['setup']>; leftover?: Partial<OpenCodeSwitchStatus['leftover']> };

function draw({ setup, leftover, ...status }: StatusChange = {}, input: Partial<OpenCodeSwitchScreenInput> = {}): { text: string; buttons: string[] } {
  const screen = buildOpenCodeSwitchScreen({
    status: {
      runs: 1, switchedAtMs: null, job: null, lastFailure: null, ...status,
      setup: { ...nothingInSetup, ...setup },
      leftover: { unprovenEndpoint: null, unreadRecords: [], failedPids: [], ...leftover },
    },
    offer: { problems: [], signInAgain: [] },
    notSignedIn: [],
    isFailureDismissed: false,
    getTopicName: (key) => (key === shop ? 'Shop' : `#${key.thread}`),
    getAccountName: (account) => (account === 'work' ? 'Work' : account),
    getKeyTitle: ({ account, provider }) => ({ name: account ?? 'Main', providerName: provider }),
    nodeVersion: '22.14.0',
    version: '2.5.1',
    formatTime: () => '4 Jan 14:05',
    ...input,
  });
  return { text: screen.text, buttons: screen.rows.flat().map(({ label, data }) => `${label}|${data}`) };
}

const switchButton = `Switch to OpenCode 2|${openCodeSwitchCallbacks.start}`;
const againButton = `Try again|${openCodeSwitchCallbacks.start}`;
const retryButton = `Try again|${openCodeSwitchCallbacks.retry}`;
const cancelButton = `Cancel|${openCodeSwitchCallbacks.cancel}`;

describe('before the switch', () => {
  it('says what happens to the topics, which accounts to sign in again and that there is no way back', () => {
    const { text, buttons } = draw({}, { offer: { problems: [], signInAgain: [work, second] } });
    assert.equal(text, [
      'OpenCode 2: off',
      topicsLine,
      'Sign in again afterwards:\n• «Work» (OpenAI)\n• «Second» (OpenAI)',
      'Downloads about 135 MB, waits until the agents finish, then restarts the bot.',
      `⚠️ ${noWayBack}`,
    ].join('\n\n'));
    assert.deepEqual(buttons, [switchButton]);
  });

  it('leaves the list of accounts out when there is none', () => {
    assert.doesNotMatch(draw().text, /Sign in/);
  });

  const problems: Array<[OpenCodeSwitchProblem, string]> = [
    [{ kind: 'restart' }, 'it needs Node 22.15 or newer, the bot runs on 22.14.0'],
    [{ kind: 'node', required: '22.13.0' }, 'it needs Node 22.13.0 or newer, the bot runs on 22.14.0'],
    [{ kind: 'noBuild' }, 'there is no OpenCode 2 for this machine'],
    [{ kind: 'noSpace', requiredBytes: 1024 ** 3 }, 'it needs 1 GB of free space on the disk'],
    [{ kind: 'remoteServer' }, 'the bot uses an OpenCode server on another machine (OPENCODE_URL)'],
    [{ kind: 'update' }, 'the bot is being updated, come back when that is done'],
    [{ kind: 'accountsUnreadable' }, 'the sign-ins of OpenCode 1 cannot be read'],
    [{ kind: 'activationUnreadable' }, 'the file ACTIVE.json cannot be read'],
  ];
  for (const [problem, reason] of problems) {
    it(`${problem.kind}: the reason stands in place of the button`, () => {
      const { text, buttons } = draw({}, { offer: { problems: [problem], signInAgain: [] } });
      assert.ok(text.endsWith(`\n\nNot possible now: ${reason}.`), text);
      assert.deepEqual(buttons, []);
    });
  }

  it('a bot that cannot restart itself on a new enough Node does not blame Node', () => {
    const { text } = draw({}, { offer: { problems: [{ kind: 'restart' }], signInAgain: [] }, nodeVersion: '22.15.0' });
    assert.match(text, /Not possible now: the bot cannot restart itself here\.$/);
  });

  it('names every problem', () => {
    const { text } = draw({}, { offer: { problems: [{ kind: 'noBuild' }, { kind: 'update' }], signInAgain: [] } });
    assert.match(text, /Not possible now: there is no OpenCode 2 for this machine; the bot is being updated, come back when that is done\.$/);
  });
});

describe('while it is prepared', () => {
  const cancellable = { isCancellable: true, isCancelling: false, busy: null };
  const steps: Array<[NonNullable<OpenCodeSwitchStatus['job']>, string[], string[]]> = [
    [{ step: 'checks', ...cancellable }, ['⏳ checking that it can work here'], [cancelButton]],
    [{ step: 'binary', ...cancellable }, ['⏳ downloading about 135 MB'], [cancelButton]],
    [{ step: 'trial', ...cancellable }, ['✓ downloaded', '⏳ starting OpenCode 2 for a test'], [cancelButton]],
    [{ step: 'idle', ...cancellable }, ['✓ downloaded', '✓ starts on this machine', '⏳ waiting until the agents finish'], [cancelButton]],
    [{ step: 'idle', ...cancellable, busy: { topics: [shop] } }, ['✓ downloaded', '✓ starts on this machine', '⏳ waiting until the agents finish: «Shop»'], [cancelButton]],
    [{ step: 'collect', ...cancellable }, ['✓ downloaded', '✓ starts on this machine', '✓ the agents have finished', '⏳ reading the conversations'], [cancelButton]],
    [{ step: 'commit', isCancellable: false, isCancelling: false, busy: null },
      ['✓ downloaded', '✓ starts on this machine', '✓ the agents have finished', '✓ the conversations are read', '⏳ restarting the bot'], []],
    [{ step: 'restart', isCancellable: false, isCancelling: false, busy: null },
      ['✓ downloaded', '✓ starts on this machine', '✓ the agents have finished', '✓ the conversations are read', '⏳ restarting the bot'], []],
  ];
  for (const [job, lines, expected] of steps) {
    it(`${job.step}${job.busy ? ', agents at work' : ''}: what is done and what goes on`, () => {
      const { text, buttons } = draw({ job });
      assert.equal(text, ['Switching to OpenCode 2…', ...lines].join('\n'));
      assert.deepEqual(buttons, expected);
    });
  }

  it('a cancel is seen at once, and not offered twice', () => {
    const { text, buttons } = draw({ job: { step: 'binary', isCancellable: false, isCancelling: true, busy: null } });
    assert.equal(text, 'Cancelling the switch to OpenCode 2…');
    assert.deepEqual(buttons, []);
  });

  it('many busy topics do not outgrow a message', () => {
    const topics = Array.from({ length: 200 }, (_, index) => makeTelegramKey(-1001111111111, index + 100));
    const { text } = draw({ job: { step: 'idle', ...cancellable, busy: { topics } } });
    assert.match(text, /«#100», .*«#109» \+190$/);
  });
});

describe('when it did not happen', () => {
  const failures: Array<[OpenCodeSwitchFailure, string]> = [
    [{ kind: 'binary', cause: 'download' }, 'the download broke off'],
    [{ kind: 'binary', cause: 'checksum' }, 'the downloaded file is not the right one'],
    [{ kind: 'binary', cause: 'unpack' }, 'the downloaded file could not be unpacked'],
    [{ kind: 'binary', cause: 'version' }, 'the downloaded OpenCode 2 does not run on this machine'],
    [{ kind: 'binary', cause: 'disk' }, 'the download could not be saved to the disk'],
    [{ kind: 'trial' }, 'OpenCode 2 does not start on this machine, the bot\'s log says why'],
    [{ kind: 'busy', busy: { topics: [shop] } }, 'the agents did not finish within 2 hours: «Shop»'],
    [{ kind: 'busy', busy: { topics: [] } }, 'the agents did not finish within 2 hours'],
    [{ kind: 'noSpace' }, 'no space left on the disk'],
    [{ kind: 'restart' }, 'the bot did not restart'],
    [{ kind: 'interrupted' }, 'the bot was stopped in the middle'],
    [{ kind: 'unexpected' }, 'something went wrong, the bot\'s log has the details'],
    [{ kind: 'refused', problems: [{ kind: 'update' }] }, 'the bot is being updated, come back when that is done'],
  ];
  for (const [lastFailure, reason] of failures) {
    it(`${JSON.stringify(lastFailure)}: why, that nothing changed, and the whole offer again`, () => {
      const { text, buttons } = draw({ lastFailure });
      assert.equal(text.split('\n\n')[0], `OpenCode 2 was not switched on: ${reason}. Nothing changed.`);
      assert.ok(text.includes(topicsLine) && text.endsWith(noWayBack), text);
      assert.deepEqual(buttons, [againButton]);
    });
  }

  it('a cancel is no failure', () => {
    for (const lastFailure of [{ kind: 'cancelled' }, { kind: 'binary', cause: 'cancelled' }] satisfies OpenCodeSwitchFailure[]) {
      const { text, buttons } = draw({ lastFailure });
      assert.equal(text.split('\n\n')[0], 'The switch to OpenCode 2 is cancelled. Nothing changed.');
      assert.deepEqual(buttons, [switchButton]);
    }
  });

  it('a problem that is still there is said once, and offers no button', () => {
    const problem: OpenCodeSwitchProblem = { kind: 'update' };
    const { text, buttons } = draw({ lastFailure: { kind: 'refused', problems: [problem] } }, { offer: { problems: [problem], signInAgain: [] } });
    assert.equal(text.split('\n\n')[0], 'OpenCode 2: off');
    assert.equal(text.split('being updated').length, 2);
    assert.deepEqual(buttons, []);
  });

  it('OpenCode 1 does not start: the topics would begin without a summary, and the person decides', () => {
    const anyway = `Switch anyway|${openCodeSwitchCallbacks.startAnyway}`;
    const dismiss = `Cancel|${openCodeSwitchCallbacks.dismiss}`;
    const named = draw({ lastFailure: { kind: 'formerServerDown', accounts: ['work'] } });
    assert.equal(named.text.split('\n\n')[0],
      'OpenCode 1 does not start here for «Work», the bot\'s log says why. Its topics would begin without a summary. Nothing changed so far.');
    assert.equal(named.text.split('\n\n')[1], 'The other OpenCode topics go on in a new conversation, and their agents get a summary of the last one. Claude topics stay as they are.',
      'it must not promise every topic a summary right after');
    assert.ok(named.text.endsWith(noWayBack));
    assert.deepEqual(named.buttons, [anyway, dismiss]);
    const all = draw({ lastFailure: { kind: 'formerServerDown', accounts: [null, 'work'] } });
    assert.match(all.text, /^OpenCode 1 does not start here, the bot's log says why\. Its topics would begin/);
  });

  it('dismissed, that is the offer as before', () => {
    const { text, buttons } = draw({ lastFailure: { kind: 'formerServerDown', accounts: ['work'] } }, { isFailureDismissed: true });
    assert.match(text, /^OpenCode 2: off\n/);
    assert.deepEqual(buttons, [switchButton]);
  });
});

describe('on OpenCode 2', () => {
  const on = { runs: 2, switchedAtMs: 1 } as const;

  it('says since when, and the version', () => {
    assert.deepEqual(draw(on), { text: 'OpenCode 2: on since 4 Jan 14:05\nVersion 2.5.1', buttons: [] });
    assert.equal(draw({ runs: 2 }).text, 'OpenCode 2: on\nVersion 2.5.1');
  });

  it('while the start sets it up nothing is asked of the person', () => {
    const { text, buttons } = draw({ ...on, setup: { isRunning: true, failure: 'no space left on the disk', openKeys: [{ account: 'work', provider: 'openai' }] } });
    assert.equal(text, 'OpenCode 2: on since 4 Jan 14:05\nVersion 2.5.1\n\n⏳ Getting the accounts and topics ready…');
    assert.deepEqual(buttons, []);
  });

  it('names the accounts to sign in, with the command', () => {
    assert.match(draw(on, { notSignedIn: [work, second] }).text, /\n\nNot signed in: «Work» \(OpenAI\), «Second» \(OpenAI\) — \/accounts$/);
  });

  it('not ready: why, what the topics do, and the way on', () => {
    const { text, buttons } = draw({ ...on, setup: { failure: 'no space left on the disk' } });
    assert.equal(text, 'OpenCode 2 is on, but not ready: no space left on the disk. OpenCode topics wait and keep their messages; Claude works.');
    assert.deepEqual(buttons, [retryButton]);
  });

  it('an account whose server is down, and keys that could not be stored', () => {
    const { text, buttons } = draw({ ...on, setup: {
      silentAccounts: [{ account: 'work', reason: 'its server does not start' }, { account: null, reason: 'its server does not start' }],
      openKeys: [{ account: 'second', provider: 'openai' }],
    } });
    assert.match(text, /\n«Work» is not ready: its server does not start\. Its topics wait\.\n/);
    assert.match(text, /\nThe default login of OpenCode 2 is not ready: its server does not start\. Its topics wait\.\n/);
    assert.match(text, /\nAPI key not brought over yet: «second» \(openai\)$/);
    assert.deepEqual(buttons, [retryButton]);
  });

  it('names what still runs of OpenCode 1', () => {
    const { text, buttons } = draw({ ...on, leftover: { unprovenEndpoint: 'http://127.0.0.1:4096', unreadRecords: ['opencode-profiles/work/server.json'], failedPids: [4711, 4712] } });
    assert.match(text, /\nAn OpenCode server that the bot did not start runs at http:\/\/127\.0\.0\.1:4096\. The bot leaves it alone\.\n/);
    assert.match(text, /\nOpenCode 1 could not be stopped, process 4711, 4712\. The next start of the bot tries again\.\n/);
    assert.match(text, /\nAn OpenCode 1 server may still run, its record cannot be read: opencode-profiles\/work\/server\.json$/);
    assert.deepEqual(buttons, []);
  });
});

describe('when neither version can go on', () => {
  it('only a restart helps: no button', () => {
    const { text, buttons } = draw({ setup: { failure: 'the bot has to be restarted', isRestartNeeded: true } });
    assert.equal(text, 'OpenCode is not ready: the bot has to be restarted. OpenCode topics wait and keep their messages; Claude works.');
    assert.deepEqual(buttons, []);
  });

  it('ACTIVE.json is damaged and the bot knows what was in it: it is written anew', () => {
    const { text, buttons } = draw({ runs: null, setup: { failure: 'the file ACTIVE.json cannot be read' } });
    assert.match(text, /^OpenCode is not ready: the file ACTIVE\.json cannot be read\./);
    assert.doesNotMatch(text, /Delete/);
    assert.deepEqual(buttons, [retryButton]);
  });

  it('it does not know: what to do by hand', () => {
    const { text, buttons } = draw({ runs: null, setup: { failure: 'the file ACTIVE.json cannot be read', isRestartNeeded: true } });
    assert.match(text, /\n\nDelete opencode2\/ACTIVE\.json in the bot's data folder and restart the bot\.$/);
    assert.deepEqual(buttons, []);
  });
});
