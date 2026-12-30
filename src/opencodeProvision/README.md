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
