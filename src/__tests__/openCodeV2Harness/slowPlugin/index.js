// An OpenCode 2 plugin for the live tests that does nothing but take its time to start: while it does, the server lists its
// built-in models alone. A reload by itself is over in some 100 ms; with this one a test can act in the middle of it.
'use strict';
Object.defineProperty(exports, '__esModule', { value: true });

const setupMs = 3_000;

exports.default = {
  id: 'charness-slow',
  setup: () => new Promise((resolve) => setTimeout(resolve, setupMs)),
};
