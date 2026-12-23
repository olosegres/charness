# The Charness plugin of OpenCode 2

What Charness adds inside an OpenCode 2 server. It takes the place of patches of a forked OpenCode: the server stays the stock one.

## Scenarios

- A topic that runs on OpenCode 2 gets the plugin with its server; a worker started by an agent gets the same one. Nothing to
  install or configure by hand.
- A conversation is compacted, asked for or by itself: the summary follows Charness's own format (the user's goals kept word
  for word, the open work first, the next steps last), in place of OpenCode's.
- The user compacts with their own instruction: it reaches that compaction and no other. When it cannot, the compaction fails
  and says so instead of running without it.
- A compaction by itself that cannot take the Charness format runs with OpenCode's own and the server's log says so: the work
  goes on.
- The self-review section switched off in a topic is off for the topic's sub-agents too.
- Charness is updated: the running servers take the new plugin within seconds. Running commands, open questions, permission
  requests, a compaction under way and MCP servers added at run time all go on.
- A release ships a plugin that does not load: the servers go on with the one before it and `ping` says why. A later release
  puts it right with no restart.
- A release ships a plugin whose start-up fails: its features are off until the next release; a restart would load the same.

## Loading

The `plugins` entry of the server's config is the FOLDER, never a file (a configured file is skipped without a word).

| Who | Folder |
|---|---|
| the bot's servers | the bot's own copy, `DATA_DIR/opencode2/plugin` (`utils/installOpenCodePlugin.ts`) |
| a worker's one-shot process | `<package>/dist/opencodePlugin` |

- `tsc` builds it to CommonJS, no bundler, no dependency: the folder imports only its own files and Node built-ins
  (`openCodePluginBoundary.test.ts`), with its own types of OpenCode's API (`openCodeApi.ts`).
- The bot's copy, because npm replaces the package folder: OpenCode then loses its watch and never picks up the update after that.
- OpenCode reloads a plugin when its `index.js` gets a new modification time and ignores changes of the other files. So the
  installer writes every helper first, `index.js` last, then its marker (`build.json`: build hash and package version).
- `index.ts` is a loader around `plugin.ts`: it keeps the last build that set itself up, for the folder whose new files do not
  load. That build lives in the server's memory only.
- `utils/getPluginUpdateAction.ts` says what to do when a server does not answer with the new build 5 s after the write. A
  restart is the last resort, and never `POST /api/location/reload`: it cancels open questions and permission requests.

## RPC (id `charness`, one per folder)

Only a holder of the server's password can call it; no answer carries conversation text.

| Method | Answer |
|---|---|
| `ping()` | `{version, build, loadError?}`: the package version, the hash of the build that answers, why a newer one did not load |
| `compact({sessionID, id, instruction?})` | the admitted item. Errors: `anotherCompactionPending {id}` (that one runs without this instruction), `alreadyStarted`, `compactionRefused {message}`, `sessionNotHere {directory}` |
| `setSessionFlags({sessionID, selfReviewOff})` | `{}`. Error: `sessionNotHere {directory}` |

Every error is declared: an undeclared one reaches the caller as a bare "RPC call failed". The caller repeats; `id` ascends
like the server's own message ids, and the same one sent again is the same compaction.

## Compaction

`compaction.background` must be `false` in the config of every server that loads the plugin: a background summary is written
before its compaction exists. `compaction.type: "native"` must never be set: there is no prompt to replace then.

- OpenCode appends its own summary prompt AFTER the hooks, so the `compaction` hook only builds ours (`summaryPrompt.ts`) and
  the request is changed on its way out: the LAST text that begins like OpenCode's is replaced
  (`replaceCompactionPrompt.ts`). Its second try keeps ours, with its one-line reminder behind it.
- Over HTTP that is the `http.request` hook (gzip and zstd bodies too; a request signed with AWS keys is left alone).
  `claude-agent` never goes through it: its model is wrapped in the `aisdk` `language` hook.
- A reworded prompt of OpenCode is a manual compaction that fails with our message, and an automatic one that goes out as it
  was. A new pin that rewords it turns `openCodePluginCompactionLive.test.ts` red.
- An automatic compaction is never failed: OpenCode repeats it before every model call, which would leave the session stuck.

## Tests

The live tests run the pinned binary on the BUILT plugin: `yarn build`, then `yarn test:live` or one file (harness:
`src/__tests__/openCodeV2Harness/`). `openCodePluginLoadingLive.test.ts`: loading, updates while busy, broken builds.
`openCodePluginCompactionLive.test.ts`: what reaches the model, which compaction an instruction reaches, the self-review
switch. `openCodePluginCompaction.test.ts`: storage clean-up and the cases a real server cannot be made to show.
