# The Charness plugin of OpenCode 2

What Charness adds inside an OpenCode 2 server. It takes the place of patches of a forked OpenCode: the server stays the stock one.

## Scenarios

- A topic that runs on OpenCode 2 gets the plugin with its server; a worker started by an agent gets the same one. Nothing to
  install or configure by hand.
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

## Tests

The live tests run the pinned binary on the BUILT plugin: `yarn build`, then `yarn test:live` or one file (harness:
`src/__tests__/openCodeV2Harness/`). `openCodePluginLoadingLive.test.ts`: loading, updates while busy, broken builds.
