# Provisioning OpenCode 2

What a bot needs before and around a move to OpenCode 2 that no adapter does: the binary, the activation file, the other
version's servers, and what an OpenCode 1 account leaves to carry over. Only the switch calls these; `launch()` of the
OpenCode 2 server still expects the binary to be there.

## The binary (`releaseAssets.ts`, `installBinary.ts`)

- `pickAsset(platform, arch, libc)`: the release archive of the pin and its sha256, from the release's `SHA256SUMS`. `null`
  for a system with no build (all but Linux with glibc on x64 / arm64). A new pin needs `releaseSumsVersion` and new sums.
- `installOpenCodeBinary`: download into `DATA_DIR/tools/.staging` → sha256 → unpack → `--version` → rename to
  `DATA_DIR/tools/opencode/<pin>/opencode`. A binary already there that answers with the pin is kept.
- A failure is an `OpenCodeInstallError` with a `kind`: `download`, `checksum`, `unpack`, `version`, `disk`, `cancelled`.
  Nothing is left at the binary's place; the next run clears what a killed one left.
- `--version` runs with folders of its own, so it never opens the data of the OpenCode 1 in use.

## The activation file (`activationFile.ts`; read by `../openCodeV2/selectOpenCodeVersion.ts`)

- `DATA_DIR/opencode2/ACTIVE.json` = `{ format: 2, openCode, switchId, signInFirst }`: the next start runs OpenCode 2,
  whatever version it names. The older `{ pin }` shape still means OpenCode 2 only for this build's pin.
- No file: OpenCode 1. The way back moves the file to `ACTIVE.json.previous`.
- A file that cannot be read means neither: `checkIsOpenCodeV2ActivationUnreadableOf`, and no OpenCode server may start.

## The other version's servers (`ownServers.ts`, `trialServer.ts`)

- After a move the servers of the version left behind stay up. `stopLeftoverServers(dataDirectory, runningVersion, recorded)`
  stops them: OpenCode 2 by each store's `server.json`, OpenCode 1 by each named login's `.server` and the server at
  `OPENCODE_URL` when proven. Never one the bot cannot prove its own; that one is returned as `unprovenEndpoint`.
- Proof of the default OpenCode 1 server (`findOwnOpenCodeServer`, `../installManager.ts`): this process's handle or a
  saved hot record of a start, else the bot's random password (refused without it, taken with it). With
  `OPENCODE_PASSWORD` set the password proves nothing, so a plain bot can only prove it BEFORE it restarts: list then and
  pass the list as `recorded`.
- `startTrialServer`: the default server of the version the bot moves to, started while the other still works.
- Restarting onto the other version: a plain bot in place, when `getPlainRestartProblems` is empty
  (`../selfUpdate/restart.ts`); a hot one by a new worker (`../selfUpdate/reloadHotWorker.ts`).
