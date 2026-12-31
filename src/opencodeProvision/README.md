# Provisioning OpenCode 2

What a bot needs before and around its move to OpenCode 2 that no adapter does: the binary, the activation file, the servers of
OpenCode 1, and what an OpenCode 1 account leaves to carry over. The move is made once: there is no way back. Only the switch
calls these, but for `mendOpenCodeBinary`.

## The binary (`releaseAssets.ts`, `installBinary.ts`, `mendBinary.ts`)

- `pickAsset(platform, arch, libc)`: the release archive of the pin and its sha256, from the release's `SHA256SUMS`. `null`
  for a system with no build (all but Linux with glibc on x64 / arm64). A new pin needs `releaseSumsVersion` and new sums.
- `getProcessLibc` asks Node's report with `excludeNetwork` on: else it looks up the name of every open connection.
- `installOpenCodeBinary`: download into `DATA_DIR/tools/.staging` → sha256 → unpack → `--version` → rename to
  `DATA_DIR/tools/opencode/<pin>/opencode`. A binary already there that answers with the pin is kept;
  `onDownload` is called only when a download begins.
- A failure is an `OpenCodeInstallError` with a `kind`: `download`, `checksum`, `unpack`, `version`, `disk`, `cancelled`.
  Nothing is left at the binary's place; the next run clears what a killed one left.
- `--version` runs with folders of its own, so it never opens the data of the OpenCode 1 in use.
- `mendOpenCodeBinary` runs ahead of every start of an OpenCode 2 server of the bot (`createAdapter.ts`). A binary that is missing, or answers with
  another version, is downloaded again: once, in the background, for all accounts. No start of a server waits for that: it is refused at once with
  `OpenCodeBinaryDownloadingError`, whose `ended` settles as the download does. A failure is remembered for 4 minutes, and until then the starts are
  refused with it and begin no other download; «Try again» and the bot's own next try (`../openCodeHold.ts`) forget it first. A failure of the disk
  (`disk`) is remembered for an hour, and only «Try again» forgets it: the bot's own tries would download the archive every few minutes.
- A binary that is there and gives no version is judged by how it ended. By itself (an exit code, no output, a fault such as SIGBUS): it is damaged and
  is downloaded again. Not within 5 s (a busy computer), stopped from outside, or impossible to start: the server is tried from it. The log names the
  file and the reason either way. Where a whole download gives no version either, such a file is left for an hour and the server is tried: the archive
  has about 135 MB. The switch, which nobody waits for, downloads every silent one again.

## The activation file (`activationFile.ts`; read by `../openCodeV2/selectOpenCodeVersion.ts`)

- `DATA_DIR/opencode2/ACTIVE.json` = `{ format: 2, openCode, switchId, signInFirst }`: the next start runs OpenCode 2,
  whatever version it names. The older `{ pin }` shape still means OpenCode 2 only for this build's pin.
- Once `state.json` holds `openCodeSwitch`, the conversations belong to OpenCode 2 and it runs whatever became of the file: lost or
  damaged, the bot writes it anew. The selector itself only reads.
- Before that: no file is OpenCode 1 (`deleteOpenCodeV2Activation` undoes a switch whose restart never came), and a file that cannot
  be read is neither version (`checkIsOpenCodeV2ActivationUnreadableOf`): no OpenCode server may start.

## The other version's servers (`ownServers.ts`, `trialServer.ts`)

- After a move the servers of the version left behind stay up. `stopLeftoverServers(dataDirectory, runningVersion, recorded)`
  stops them: OpenCode 2 by each store's `server.json`, OpenCode 1 by each named login's `.server` and the server at
  `OPENCODE_URL` when proven. Never one the bot cannot prove its own; that one is returned as `unprovenEndpoint`.
- Nothing is there at `OPENCODE_URL` only when it refuses the connection (or is no address): a server that is silent or
  answers with an error is named. A store or login whose record cannot be read is returned in `unreadRecords`.
- A data folder another running instance holds: `listOwnServers` and `stopOwnServers` throw.
- Proof of the default OpenCode 1 server (`findOwnOpenCodeServer`, `../installManager.ts`): this process's handle or a
  saved hot record of a start, else the bot's random password (refused without it, taken with it). With
  `OPENCODE_PASSWORD` set the password proves nothing, so a plain bot can only prove it BEFORE it restarts: list then and
  pass the list as `recorded`.
- `startTrialServer({ dataDirectory, signInFirst })`: the default server of OpenCode 2, started while OpenCode 1 still works.
- Restarting onto OpenCode 2: a plain bot in place, when `getPlainRestartProblems` is empty
  (`../selfUpdate/restart.ts`); a hot one by a new worker (`../selfUpdate/reloadHotWorker.ts`).

## Accounts and keys (`carryAccounts.ts`, `carryKeys.ts`)

- `carryOpenCodeAccounts(dataDirectory)`: every OpenCode 1 named login becomes an OpenCode 2 account of the same id, name and
  provider, so topics, limits and lists keep naming it. Can be run again. An account made on OpenCode 2 under another id stays.
- It throws, and nothing may then run, when an account cannot be read or written: a topic whose account is missing would run on
  the default login.
- `listOpenCodeKeysToCarry` → `carryOpenCodeKey({ dataDirectory, client, key })`, one call per account and provider, on the
  server of the account's store: `stored`, `hasLogin` (a sign-in already there stays in use), `noKeyWay`, `noKey`. A throw
  means "not tried": try again.
- `listOpenCodeSignInFirstProviders()` = `signInFirst` of the activation and of the trial server: every provider with any
  sign-in of the default login, so no key of the environment or config pays before the carried one is stored.
- OpenCode 1's files are only read. Browser sign-ins are not carried; neither is the extra data a key was saved with
  (`metadata` in `auth.json`): a provider that requires it answers `noKeyWay`.
