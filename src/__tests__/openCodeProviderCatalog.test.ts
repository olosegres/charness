/**
 * `utils/openCodeProviderCatalog.ts` — OpenCode's `GET /provider` catalog as the accounts need it: parsing (tolerant of
 * a changed shape), OpenCode's own provider order, a provider's display name.
 */

/** Test case: N/A — Charness has no Jira tracker. */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { checkIsValidProviderId, compareOpenCodeProviders, getOpenCodeProviderName, parseOpenCodeProviderCatalog } from '../utils/openCodeProviderCatalog';

describe('parseOpenCodeProviderCatalog', () => {
  it('reads each provider\'s id, name, source and key variables, and the connected ids; models are not kept', () => {
    const catalog = parseOpenCodeProviderCatalog({
      all: [
        { id: 'openrouter', name: 'OpenRouter', source: 'env', env: ['OPENROUTER_API_KEY'], models: { 'some/model': {} } },
        { id: 'opencode', name: 'OpenCode Zen', source: 'custom', env: ['OPENCODE_API_KEY'] },
        { id: 'local', source: 'config', env: 'not-a-list' },
        { id: '../escape', name: 'Bad' },
        { name: 'No id' },
        'not an object',
      ],
      default: {},
      connected: ['openrouter', 'opencode', '../escape', 7],
    });
    assert.deepEqual(catalog, {
      providers: [
        { id: 'openrouter', name: 'OpenRouter', source: 'env', env: ['OPENROUTER_API_KEY'] },
        { id: 'opencode', name: 'OpenCode Zen', source: 'custom', env: ['OPENCODE_API_KEY'] },
        { id: 'local', name: 'local', source: 'config', env: [] },
      ],
      connected: ['openrouter', 'opencode'],
    });
  });

  it('an unknown source reads as none, and a body of another shape as an empty catalog', () => {
    assert.equal(parseOpenCodeProviderCatalog({ all: [{ id: 'x', name: 'X', source: 'plugin' }] }).providers[0].source, null);
    assert.deepEqual(parseOpenCodeProviderCatalog(null), { providers: [], connected: [] });
    assert.deepEqual(parseOpenCodeProviderCatalog({ all: 'x', connected: 'y' }), { providers: [], connected: [] });
  });
});

describe('compareOpenCodeProviders', () => {
  it('sorts OpenCode\'s featured providers first in its own order, then the rest by name', () => {
    const providers = [
      { id: 'zai', name: 'Z.AI' },
      { id: 'openrouter', name: 'OpenRouter' },
      { id: 'alibaba', name: 'Alibaba' },
      { id: 'openai', name: 'OpenAI' },
      { id: 'vercel', name: 'Vercel AI Gateway' },
      { id: 'opencode', name: 'OpenCode Zen' },
      { id: 'anthropic', name: 'Anthropic' },
      { id: 'google', name: 'Google' },
      { id: 'github-copilot', name: 'GitHub Copilot' },
    ];
    assert.deepEqual([...providers].sort(compareOpenCodeProviders).map(({ id }) => id), [
      'opencode', 'openai', 'github-copilot', 'google', 'anthropic', 'openrouter', 'vercel', 'alibaba', 'zai',
    ]);
  });
});

describe('getOpenCodeProviderName / checkIsValidProviderId', () => {
  it('names a provider by the catalog, else by its id', () => {
    const catalog = parseOpenCodeProviderCatalog({ all: [{ id: 'openai', name: 'OpenAI' }], connected: [] });
    assert.equal(getOpenCodeProviderName(catalog, 'openai'), 'OpenAI');
    assert.equal(getOpenCodeProviderName(catalog, 'local'), 'local');
    assert.equal(getOpenCodeProviderName(null, 'openai'), 'openai');
  });

  it('accepts only provider ids that are safe path segments', () => {
    assert.equal(checkIsValidProviderId('openai'), true);
    assert.equal(checkIsValidProviderId('github-copilot'), true);
    assert.equal(checkIsValidProviderId('cloudflare_workers'), true);
    assert.equal(checkIsValidProviderId('wafer.ai'), true);
    assert.equal(checkIsValidProviderId('../openai'), false);
    assert.equal(checkIsValidProviderId('OpenAI'), false);
    assert.equal(checkIsValidProviderId(''), false);
  });
});
