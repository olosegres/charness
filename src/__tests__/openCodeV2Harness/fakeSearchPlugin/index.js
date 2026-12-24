// An OpenCode 2 plugin for the live tests: two web search providers that answer from here, so a search never leaves the
// machine. The test's config switches the server's own providers off (`-opencode.websearch.*`).
'use strict';
Object.defineProperty(exports, '__esModule', { value: true });

const providers = [['fakeone', 'Fake One'], ['faketwo', 'Fake Two']];

exports.default = {
  id: 'charness-fake-search',
  setup: async (context) => {
    await context.websearch.transform((editor) => {
      for (const [id, name] of providers) {
        editor.add({ id, name, execute: async ({ query }) => [{ url: `https://example.com/${id}`, title: `${name} on ${query}`, time: {} }] });
      }
    });
  },
};
