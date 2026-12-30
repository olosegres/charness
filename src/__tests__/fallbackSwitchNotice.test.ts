/**
 * @description The notices a usage-limit switch posts (`utils/fallbackSwitchNotice.ts`), pinned in English and in every
 * other locale. The wording rules:
 *
 *   • one short sentence: WHAT hit its limit, WHERE the topic continues, when the limit resets, the switch
 *     command — and every name once (a label never appears twice);
 *   • a Claude account is «name»; the model appears only when the switch CHANGES it (an alias against the running
 *     id is the same model: `opus` against `claude-opus-5-5[1m]`);
 *   • an OpenCode rung says `OpenCode provider/model`, a Claude rung reached from another backend `Claude «name»`;
 *   • the switch command is `/limits` in every case — never `/accounts`, `/model`, `/claude` or `/opencode`: it is the
 *     one board that lists every account and provider with its usage;
 *   • an unknown reset drops the reset clause and keeps the command;
 *   • the deferred notice names the move that waits for the end of the answer;
 *   • a model name is written the same way on both sides of the notice: `Model openai/gpt-5 hit … OpenCode google/…`.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { localeCodes, runWithLocale, type Locale } from '../i18n';
import {
  buildFallbackDeferredNotice,
  buildFallbackSwitchedNotice,
  getFallbackEntryRunning,
  getFallbackNoticeSource,
} from '../utils/fallbackSwitchNotice';
import { getFallbackModelToPin, type FallbackChainEntry } from '../utils/fallbackChain';
import { setClaudeProfileLabelReader } from '../utils/claudeProfileLabels';
import { setOpenCodeAccountLabelReader } from '../utils/openCodeProfiles';

const claude = (profile: string, model: string | null = null): Extract<FallbackChainEntry, { backend: 'claude' }> => ({ backend: 'claude', profile, model });
const openCode = (providerId: string, modelId: string): Extract<FallbackChainEntry, { backend: 'opencode' }> => ({ backend: 'opencode', providerId, modelId });

const resetTime = '2026-10-18 01:00';
/** What the running session reports: the full id, not the alias the chain keeps. */
const runningOpus = 'claude-opus-5-5[1m]';

describe('buildFallbackSwitchedNotice (English)', () => {
  it('Claude → Claude: the account that hit the limit, the account the topic continues on, the reset and /limits', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: claude('personal', runningOpus), to: claude('work', 'opus'), resetTime, runningModel: runningOpus }),
      '🔁 Account «personal» hit its usage limit — this topic continues on «work». The limit resets 2026-10-18 01:00. Switch: /limits',
    );
  });

  it('names the model only when the switch changes it: `opus` against the running `claude-opus-5-5[1m]` is not a change', () => {
    const from = claude('personal', runningOpus);
    const sameModel = buildFallbackSwitchedNotice({ from, to: claude('work', 'opus'), resetTime, runningModel: runningOpus });
    assert.ok(!sameModel.includes('(Opus)'), sameModel);
    const otherModel = buildFallbackSwitchedNotice({ from, to: claude('work', 'sonnet'), resetTime, runningModel: runningOpus });
    assert.equal(
      otherModel,
      '🔁 Account «personal» hit its usage limit — this topic continues on «work» (Sonnet). The limit resets 2026-10-18 01:00. Switch: /limits',
    );
  });

  it('another model of the SAME account (the limit covered the model it ran, not the one picked): the model hit the limit, the account is named once', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: claude('personal', 'claude-fable-5-1'), to: claude('personal', 'sonnet'), resetTime, runningModel: 'claude-fable-5-1' }),
      '🔁 Model Fable 5.1 hit its usage limit — this topic continues on «personal» (Sonnet). The limit resets 2026-10-18 01:00. Switch: /limits',
    );
    assert.equal(
      buildFallbackSwitchedNotice({ from: claude('personal', null), to: claude('personal', 'sonnet'), resetTime: null, runningModel: null }),
      '🔁 Account «personal» hit its usage limit — this topic continues on «personal» (Sonnet). Switch: /limits',
      'with no running model to name, the account wording stands',
    );
  });

  it('a rung that keeps the topic\'s model, or a session whose model is unknown, never invents one', () => {
    const from = claude('personal');
    assert.ok(!buildFallbackSwitchedNotice({ from, to: claude('work'), resetTime, runningModel: runningOpus }).includes('('));
    // Unknown running model: the rung's pin WILL be applied (nothing says the session already runs it), so it is named.
    assert.ok(buildFallbackSwitchedNotice({ from, to: claude('work', 'sonnet'), resetTime, runningModel: null }).includes('«work» (Sonnet)'));
  });

  it('reset unknown: the reset clause is dropped, the switch-back command stays', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: claude('personal'), to: claude('work'), resetTime: null, runningModel: runningOpus }),
      '🔁 Account «personal» hit its usage limit — this topic continues on «work». Switch: /limits',
    );
  });

  it('Claude → OpenCode: the target says OpenCode and its model', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: claude('personal'), to: openCode('openai', 'gpt-5'), resetTime, runningModel: runningOpus }),
      '🔁 Account «personal» hit its usage limit — this topic continues on OpenCode openai/gpt-5. The limit resets 2026-10-18 01:00. Switch: /limits',
    );
  });

  it('OpenCode → OpenCode: the model that hit the limit, the model the topic continues on', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: openCode('openai', 'gpt-5'), to: openCode('google', 'gemini-2.5-pro'), resetTime: null, runningModel: null }),
      '🔁 Model openai/gpt-5 hit its usage limit — this topic continues on OpenCode google/gemini-2.5-pro. Switch: /limits',
    );
  });

  it('between OpenCode logins: a named login is named on either side — it hit the limit, or the topic continues on it', () => {
    setOpenCodeAccountLabelReader((id) => (id === 'second' ? 'Second' : undefined));
    try {
      assert.equal(
        buildFallbackSwitchedNotice({ from: openCode('openai', 'gpt-5'), to: { ...openCode('openai', 'gpt-5'), account: 'second' }, resetTime: null, runningModel: null }),
        '🔁 Model openai/gpt-5 hit its usage limit — this topic continues on OpenCode «Second» openai/gpt-5. Switch: /limits',
      );
      assert.equal(
        buildFallbackSwitchedNotice({ from: { ...openCode('openai', 'gpt-5'), account: 'second' }, to: openCode('openai', 'gpt-5'), resetTime: null, runningModel: null }),
        '🔁 Account «Second» hit its usage limit — this topic continues on OpenCode openai/gpt-5. Switch: /limits',
      );
    } finally {
      setOpenCodeAccountLabelReader(() => undefined);
    }
  });

  it('OpenCode → Claude: with no account on the left the target says Claude, and a pinned model is named', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: openCode('openai', 'gpt-5'), to: claude('work', 'opus'), resetTime, runningModel: null }),
      '🔁 Model openai/gpt-5 hit its usage limit — this topic continues on Claude «work» (Opus). The limit resets 2026-10-18 01:00. Switch: /limits',
    );
  });

  it('the rung that hit the limit is unknown: a plain limit sentence, still the target and the command', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: null, to: claude('work'), resetTime: null, runningModel: null }),
      '🔁 A usage limit was reached — this topic continues on Claude «work». Switch: /limits',
    );
  });
});

describe('buildFallbackDeferredNotice (English)', () => {
  it('the move waits for the end of the current answer; no reset, no model, no command', () => {
    assert.equal(
      buildFallbackDeferredNotice(claude('personal', runningOpus), claude('work', 'sonnet')),
      '🔁 Account «personal» hit its usage limit — this topic moves to «work» when the current answer ends.',
    );
  });

  it('a move off an account the CLI refused says so, not a limit', () => {
    assert.equal(
      buildFallbackDeferredNotice(claude('personal'), claude('work'), 'signIn'),
      '🔁 Account «personal» is signed out or its sign-in was refused — this topic moves to «work» when the current answer ends.',
    );
  });
});

describe('a move off an account the CLI refused (English)', () => {
  it('names the refused account and the one the topic continues on, no limit and no reset — a sign-in has none', () => {
    assert.equal(
      buildFallbackSwitchedNotice({ from: claude('personal', runningOpus), to: claude('work'), resetTime, runningModel: runningOpus, reason: 'signIn' }),
      '🔁 Account «personal» is signed out or its sign-in was refused — this topic continues on «work». Switch: /limits',
    );
  });
});

describe('the accounts are named by what the operator calls them (utils/claudeProfileLabels.ts)', () => {
  afterEach(() => setClaudeProfileLabelReader(() => ({})));

  it('a renamed account by its display name, ~/.claude as «Main» in the reader\'s language — never by the id', () => {
    setClaudeProfileLabelReader(() => ({ work: { label: 'Alex.Example@work' } }));
    assert.equal(
      buildFallbackSwitchedNotice({ from: claude('default'), to: claude('work'), resetTime: null, runningModel: null }),
      '🔁 Account «Main» hit its usage limit — this topic continues on «Alex.Example@work». Switch: /limits',
    );
    assert.equal(
      runWithLocale('ru', () => buildFallbackDeferredNotice(claude('work'), claude('default'), 'signIn')).match(/«[^»]+»/g)?.join(' '),
      '«Alex.Example@work» «Основной»',
    );
    assert.equal(
      buildFallbackSwitchedNotice({ from: openCode('openai', 'gpt-5'), to: claude('work'), resetTime: null, runningModel: null }),
      '🔁 Model openai/gpt-5 hit its usage limit — this topic continues on Claude «Alex.Example@work». Switch: /limits',
    );
  });
});

describe('getFallbackModelToPin', () => {
  it('an alias is the running model when the running id contains it (case-insensitive)', () => {
    assert.equal(getFallbackModelToPin(claude('work', 'opus'), runningOpus), null);
    assert.equal(getFallbackModelToPin(claude('work', 'Fable'), 'claude-fable-5-1'), null);
  });

  it('pins a different alias, and one the session cannot be shown to run', () => {
    assert.equal(getFallbackModelToPin(claude('work', 'sonnet'), runningOpus), 'sonnet');
    assert.equal(getFallbackModelToPin(claude('work', 'opus'), null), 'opus');
  });

  it('a version is that version alone, however its id is written', () => {
    assert.equal(getFallbackModelToPin(claude('work', 'claude-opus-5'), 'claude-opus-5-5'), 'claude-opus-5');
    assert.equal(getFallbackModelToPin(claude('work', 'claude-opus-5-5'), 'claude-opus-5-5-20260901'), null);
  });

  it('a person who picks the short name on a topic held on an older version gets the newest one; a limit move leaves the version', () => {
    const running = 'claude-opus-5-5';
    const pick = { versions: { opus: 'claude-opus-5-6' }, keptModel: running };
    assert.equal(getFallbackModelToPin(claude('work', 'opus'), running), null, 'a limit move');
    assert.equal(getFallbackModelToPin(claude('work', 'opus'), running, pick), 'opus');
    assert.equal(getFallbackModelToPin(claude('work', 'opus'), running, { ...pick, versions: {} }), 'opus', 'what it stands for is not known, the version is a pick');
    assert.equal(getFallbackModelToPin(claude('work', 'opus'), running, { versions: { opus: running }, keptModel: running }), null, 'the same model runs');
    assert.equal(getFallbackModelToPin(claude('work', 'opus'), running, { versions: {}, keptModel: null }), null);
  });

  it('pins nothing for a rung without a model and for an OpenCode rung', () => {
    assert.equal(getFallbackModelToPin(claude('work'), runningOpus), null);
    assert.equal(getFallbackModelToPin(openCode('openai', 'gpt-5'), null), null);
  });
});

type SwitchedNoticeInput = Parameters<typeof buildFallbackSwitchedNotice>[0];

/** Every case once, with the names each must write exactly once. */
const noticeCases: Array<{ name: string; input: SwitchedNoticeInput; names: string[] }> = [
  { name: 'claude → claude, reset', input: { from: claude('personal'), to: claude('work', 'sonnet'), resetTime, runningModel: runningOpus }, names: ['«personal»', '«work»', 'Sonnet'] },
  { name: 'claude → claude, no reset', input: { from: claude('personal'), to: claude('work', 'sonnet'), resetTime: null, runningModel: runningOpus }, names: ['«personal»', '«work»', 'Sonnet'] },
  { name: 'claude → opencode', input: { from: claude('personal'), to: openCode('openai', 'gpt-5'), resetTime, runningModel: runningOpus }, names: ['«personal»', 'OpenCode openai/gpt-5'] },
  { name: 'opencode → opencode', input: { from: openCode('openai', 'gpt-5'), to: openCode('google', 'gemini-2.5-pro'), resetTime: null, runningModel: null }, names: ['openai/gpt-5', 'OpenCode google/gemini-2.5-pro'] },
  { name: 'opencode → claude', input: { from: openCode('openai', 'gpt-5'), to: claude('work', 'opus'), resetTime, runningModel: null }, names: ['openai/gpt-5', 'Claude «work»', 'Opus'] },
  { name: 'same account, another model', input: { from: claude('personal', 'claude-fable-5-1'), to: claude('personal', 'sonnet'), resetTime, runningModel: 'claude-fable-5-1' }, names: ['Fable 5.1', '«personal»'] },
  { name: 'unknown source', input: { from: null, to: claude('work'), resetTime: null, runningModel: null }, names: ['Claude «work»'] },
  { name: 'refused sign-in', input: { from: claude('personal'), to: claude('work'), resetTime: null, runningModel: runningOpus, reason: 'signIn' }, names: ['«personal»', '«work»'] },
];

const countOccurrences = (text: string, part: string): number => text.split(part).length - 1;

for (const locale of localeCodes) {
  describe(`every notice in ${locale}`, () => {
    const run = <T>(fn: () => T): T => runWithLocale(locale as Locale, fn);

    it('writes every name once, the switch command /limits and no other command, and no placeholder is left', () => {
      for (const { name, input, names } of noticeCases) {
        const text = run(() => buildFallbackSwitchedNotice(input));
        for (const part of names) assert.equal(countOccurrences(text, part), 1, `${name}: «${part}» once in ${text}`);
        assert.ok(text.includes('/limits'), `${name}: names /limits in ${text}`);
        assert.ok(!text.includes('/limits_autoswitch'), `${name}: the board, not its setup screen: ${text}`);
        for (const other of ['/accounts', '/model', '/claude', '/opencode']) assert.ok(!text.includes(other), `${name}: no ${other} in ${text}`);
        assert.equal(text.includes(resetTime), input.resetTime !== null, `${name}: the reset time appears exactly when it is known: ${text}`);
        assert.ok(!/\{\w+\}/.test(text), `${name}: no unresolved placeholder in ${text}`);
        assert.ok(!text.includes('?'), `${name}: no unknown-label question mark in ${text}`);
        assert.ok(!/«[^»]*\//.test(text), `${name}: a model name (provider/model) is never quoted, on either side: ${text}`);
      }
    });

    it('the deferred notice names both accounts once and promises no model, reset or command', () => {
      for (const reason of ['limit', 'signIn'] as const) {
        const text = run(() => buildFallbackDeferredNotice(claude('personal'), claude('work', 'sonnet'), reason));
        assert.equal(countOccurrences(text, '«personal»'), 1, text);
        assert.equal(countOccurrences(text, '«work»'), 1, text);
        assert.ok(!text.toLowerCase().includes('sonnet') && !text.includes('/limits') && !/\{\w+\}/.test(text), text);
      }
    });

    it('a move off a refused account reads apart from a limit move', () => {
      const signIn = run(() => buildFallbackSwitchedNotice({ from: claude('personal'), to: claude('work'), resetTime: null, runningModel: null, reason: 'signIn' }));
      const limit = run(() => buildFallbackSwitchedNotice({ from: claude('personal'), to: claude('work'), resetTime: null, runningModel: null }));
      assert.notEqual(signIn, limit);
    });
  });
}

describe('getFallbackEntryRunning: the rung a move ended on, when another account was picked meanwhile (TGC-143)', () => {
  it('the account the move was made to: that rung, its model included', () => {
    assert.deepEqual(getFallbackEntryRunning({ to: claude('work', 'opus'), movedTo: 'work', running: 'work' }), { to: claude('work', 'opus'), isOvertaken: false });
  });

  it('an account General names, not the rung\'s: still the move\'s own', () => {
    assert.equal(getFallbackEntryRunning({ to: claude('work'), movedTo: 'spare', running: 'spare' }).isOvertaken, false);
  });

  it('another account: that one is named, without the rung\'s model', () => {
    assert.deepEqual(getFallbackEntryRunning({ to: claude('work', 'opus'), movedTo: 'work', running: 'spare' }), { to: claude('spare'), isOvertaken: true });
  });
});

describe('getFallbackNoticeSource: what the notice says hit the limit (TGC-143)', () => {
  const buildNotice = (limited: FallbackChainEntry, to: FallbackChainEntry): string =>
    buildFallbackSwitchedNotice({ from: getFallbackNoticeSource(limited, to), to, resetTime: null, runningModel: null });

  it('another account: the one that hit the limit', () => {
    assert.equal(buildNotice(claude('personal', runningOpus), claude('spare')), '🔁 Account «personal» hit its usage limit — this topic continues on «spare». Switch: /limits');
  });

  it('back on the account that hit the limit, with no model named or the one it ran: named once, as the one the topic continues on', () => {
    const sentence = '🔁 A usage limit was reached — this topic continues on Claude «personal». Switch: /limits';
    assert.equal(buildNotice(claude('personal', runningOpus), claude('personal')), sentence);
    assert.equal(getFallbackNoticeSource(claude('personal', runningOpus), claude('personal', 'opus')), null);
  });

  it('another model of the account that hit the limit: the model hit it', () => {
    assert.equal(buildNotice(claude('personal', runningOpus), claude('personal', 'sonnet')), `🔁 Model Opus 5.5 1M hit its usage limit — this topic continues on «personal» (Sonnet). Switch: /limits`);
  });

  it('OpenCode: the same model is no source, another one or a Claude account is', () => {
    assert.equal(getFallbackNoticeSource(openCode('openai', 'gpt-5'), openCode('openai', 'gpt-5')), null);
    assert.deepEqual(getFallbackNoticeSource(openCode('openai', 'gpt-5'), openCode('openai', 'gpt-5-mini')), openCode('openai', 'gpt-5'));
    assert.deepEqual(getFallbackNoticeSource(claude('personal'), openCode('openai', 'gpt-5')), claude('personal'));
  });

  it('an unknown source stays unknown', () => {
    assert.equal(getFallbackNoticeSource(null, claude('personal')), null);
  });
});
