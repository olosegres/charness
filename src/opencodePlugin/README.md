# The Charness plugin of OpenCode 2

What Charness adds inside an OpenCode 2 server. It takes the place of patches of a forked OpenCode: the server stays the stock one.

## Scenarios

- A topic that runs on OpenCode 2 gets the plugin with its server; a worker started by an agent gets the same one. Nothing to
  install or configure by hand.
- A conversation is compacted, asked for or by itself: the summary follows Charness's own format (the user's goals kept word
  for word, the open work first, the next steps last), in place of OpenCode's.
- The user compacts with their own instruction: it reaches that compaction and no other. When it cannot, the compaction fails
  and says so instead of running without it.
- The user withdraws a compaction that still waits: it does not run, and its instruction goes with it.
- The conversation cannot be read while such an instruction waits: the compaction that runs then fails and says so, an
  automatic one too, because the instruction may be its own.
- A compaction by itself that cannot take the Charness format runs with OpenCode's own and the server's log says so: the work
  goes on.
- The self-review section switched off in a topic is off for the topic's sub-agents too.
- After a compaction the skills the conversation had loaded are back in full by themselves, with their current text: the agent
  goes on following them without loading them again.
- A skill removed since is named as not available; one whose text is in the context anyway is only named.
- A forked or imported conversation gets the skills its summary names.
- The agent reads a large document or web page and says what it wants from it: it gets a summary for that, made by the
  provider's cheap model, in place of the whole text, and can still read any part exactly. A summary of a part says so and
  where to go on.
- The cheap model fails or does not answer within a minute: the agent gets the start of the text as it is, and how to read on.
- Code, data, images, folders, ranges and small files come as they always did.
- Charness is updated: the running servers take the new plugin within seconds. Running commands, open questions, permission
  requests, a compaction under way and MCP servers added at run time all go on.
- A release ships a plugin that does not load: the servers go on with the one before it and `ping` says why. A later release
  puts it right with no restart.
- A release ships a plugin whose start-up fails: its features are off until the next release; a restart would load the same.
- A conversation nobody picked a model for runs on the one the server chooses, with the topic's effort from the first answer on; its
  sub-agents take both from it.
- Another person signs in to an account: its conversations go on, without the thoughts only the former login's provider could read.
- The web search choice made after the server stopped waiting for it becomes the default provider of every folder, after
  restarts too; «no web search» takes the tool away from the agents. A `websearch` in the OpenCode config wins over it.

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
| `ping()` | `{version, build, loadError?}`: the package version of the folder's files, the hash of the build that answers, why a newer one did not load. With `loadError` the version is already the newer build's: tell builds apart by `build` |
| `compact({sessionID, id, instruction?})` | the admitted item. Errors: `anotherCompactionPending {id}` (that one runs without this instruction), `alreadyStarted`, `compactionRefused {message}`, `sessionNotFound`, `sessionNotHere {directory}` |
| `setSessionFlags({sessionID, selfReviewOff, effortLevels?})` | `{}`. All settings each time: one left out is gone. `effortLevels`, best first, for a session with no model of its own (§ The model of a conversation). Errors: `sessionNotFound`, `sessionNotHere {directory}` |
| `setWebSearchDefault({selection})` | `{}`. `selection`: a provider's id, `random`, or `false` for no web search. Saved in the plugin's storage (one for the server), set as the default in every loaded folder (`webSearchDefault.ts`) |
| `takeSkillsGivenTwiceNote({sessionID})` | `{note}`, `null` or `{summaryId, skills: [{name, chars}]}`, given once. Errors: `sessionNotFound`, `sessionNotHere {directory}` |

Every error a caller can act on is declared; anything else (the server's storage fails) reaches it as a bare "RPC call failed".
The caller repeats; `id` ascends like the server's own message ids, and the same one sent again is the same compaction.

- `sessionNotFound`: the session is unknown or was deleted.
- `takeSkillsGivenTwiceNote`: take it at the end of a turn. The note is written by a model request AFTER the compaction (the
  first one that holds the skill twice), so at `session.compaction.ended` there is none yet, or an older compaction's.
- `setSessionFlags`: send it again after an import or a move to another account. The flags live in the plugin's storage on
  that server and do not travel with an exported session.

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
- An automatic compaction is not failed: OpenCode repeats it before every model call, which would leave the session stuck. One
  exception: the conversation cannot be read, so nothing says which compaction runs, and an instruction waits.
- An instruction waits in `storage` until its compaction takes it. The failure of a manual compaction drops it (its id never
  runs again), so does cancelling it while it waits (`session.inbox.cancelled`), and the next compaction with an instruction of
  its own drops older ones left over.
- `compact` sent again with the id of a waiting compaction and refused then leaves that one's instruction as it was.

## The model of a conversation

`keepChosenModel.ts`, from the `experimental.model.resolve` hook. The bot does not set a default it has read (it may be a built-in,
remote one: `openCodeV2/README.md` § Contracts), and the server, which chooses the right one, asks for no effort. So for a session
that was given `effortLevels` and has no model, the hook makes the chosen model the session's own, with the first of the efforts it
offers, before the first call. A session with a model is left alone, whatever it was given before. When that fails, the call goes out
as the server has it, and the log says so.

## The answers of a former login

`formerLoginData.ts`, from the `context` AND the `compaction` hook. OpenCode sends the provider's own data back with every answer of
the history; a provider refuses a request with a thought encrypted for another login (`invalid_encrypted_content`), so every further
message and compaction of the conversation failed after another person had signed in (measured on 2.5.1 with a provider that refuses it).

- `<session>/login` holds the login (its id in the store, or the variable's name) the conversation last asked each provider with, and
  the ids of the answers former ones paid for. Those go out as a moved conversation has them (`openCodeV2/providerData.ts`): a thought
  with its readable text and the name of the field its provider sends it in, the rest without the ids of the provider's items. The stored history stays as it is.
- A renewed token keeps its id. A new sign-in of the same person has a new one: the thoughts so far are left out then too.
- A fork has new ids for its answers: until it was asked itself, it goes by the record of its source.
- No record of either (the source went to another account or was deleted, a fork of a fork nobody asked): all answers up to now count as
  a former login's. They lose their thoughts once; sent as they are, they could be refused at every message.
- Not mended: a compaction the provider made itself (`compaction: native` in the operator's own config), whose encrypted item stands
  for the history before it.

## Restore of loaded skills

`restoreSkills.ts`, from the `context` AND the `compaction` hook: without the second, the compaction request would lose the
cached prefix.

- The restore is a user message of its own right behind `<conversation-checkpoint>`, built once per checkpoint and stored, so
  every later request holds the same bytes. A skill list that fails leaves it unstored: it is built again.
- The server shows a plugin only what came after the last checkpoint, so each compaction writes a record of the skills loaded
  by then (the `skill` tool, a `skill` message, a skill attached to a prompt), newest first. It keeps its own record and the
  last checkpoint's; ids say nothing about their order (a manual compaction that waited behind an automatic one is older by id).
- No record under the checkpoint's id (a fork, an import, another server): the names of the summary's loaded-skills block.
  With a record, a name only the block holds is not given: models list skills they never loaded.
- A skill given in full whose text is also in a later message or tool result is noted once. Every request until then looks for
  it, in what the record and the request hold.
- "In the context" is a load after the checkpoint, or the skill's whole text inside the checkpoint message. The server cuts a
  tool's output to 1,250 characters in the part it keeps beside a summary, so a skill loaded by the tool comes back in full.
- The words are shared with the other backends (`skillsRestoreText.ts`).

What a session leaves in `storage` (`sessionState.ts`) goes when the session is deleted, in the folders open then.

## Summarizer

`read` and `webfetch` are wrapped (`wrapReadTool.ts`, `wrapWebfetchTool.ts`): both take a required `intent`, `read` also
`force_original`. Only what the model reads (`content`) changes.

- A call without `intent` is refused by OpenCode before the plugin runs. An optional one would be left out.
- Summarized: over 20 KiB asked for whole, and prose — `read` of `.md .markdown .mdx .rst .adoc .txt .text` (not
  `skill://`), `webfetch` of `text/html`, `text/markdown`, `text/plain`.
- The model (`pickSummaryModel.ts`): the newest plain model of the session provider's cheap family — `openai` gpt-luna,
  `google` gemini-flash, `anthropic` and `claude-agent` claude-haiku; other providers have none and get the built-in result.
- It is sent the intent and the numbered lines, at most 400,000 characters, in one call with no tools and no history
  (`experimental.generate.text`, the provider's own credential), ended after 60 s. The session's model does not change.
- `read` goes through the file page by page with the built-in, so its permission rules hold. Under an "ask" rule answered
  "once", each page asks.
- `webfetch` saves the whole page among OpenCode's saved tool outputs (`tool-output/tool_….md`, 0600): read back with no
  prompt under the default, the bot's and the workers' rules. OpenCode deletes files there older than 7 days: at its start,
  then hourly while its own clean-up is awake. Saving a page does not wake it, so in a folder that was empty at the start the
  page can stay until OpenCode saves an output of its own or restarts. A page that cannot be saved is not summarized.

## Tests

The live tests run the pinned binary on the BUILT plugin: `yarn build`, then `yarn test:live` or one file (harness:
`src/__tests__/openCodeV2Harness/`). `openCodePluginLoadingLive.test.ts`: loading, updates while busy, broken builds.
`openCodePluginCompactionLive.test.ts`: what reaches the model, which compaction an instruction reaches, the self-review
switch. `openCodePluginRestoreLive.test.ts`: the restore. `openCodePluginSummarizerLive.test.ts`: the summarizer.
`openCodeV2Harness/openCodeV2MoveLive.test.ts`: another person's sign-in.
`openCodePluginCompaction.test.ts`, `openCodePluginSummarizer.test.ts`: storage, the model picker and the cases a real
server cannot be made to show.
