import * as path from 'path';
import type { Telegram } from 'telegraf';
import { copyLocalBotApiFile, downloadFile, type DownloadOptions } from '../../utils/download';

/**
 * @description Where the bytes of a Telegram file are. A self-hosted Bot API server run with `--local` answers `getFile` with
 * the ABSOLUTE path of the file on its own disk (its README asks bots to handle exactly that) and serves no file over HTTP:
 * `localPath`, read from this machine's disk as it is. Any other answer is a path relative to the server's file endpoint:
 * `link`, telegraf's https link (it holds the bot token).
 */
export type TelegramFileSource =
  | { kind: 'localPath'; filePath: string }
  | { kind: 'link'; link: string };

/**
 * @description Ask the Bot API where the file `fileId` is. An absolute `file_path` — by this platform's rules, the test telegraf
 * makes too — is kept as the path itself and never sent through telegraf's `file:` link: the link percent-decodes back into
 * ANOTHER path when the server's folder or the file's name holds a `%`, and its host part (`file://127.0.0.1/…`) is not a
 * machine to read from. Fails as `getFile` does (a file over the Bot API's size cap, a deleted one).
 */
export async function getTelegramFileSource(telegram: Telegram, fileId: string): Promise<TelegramFileSource> {
  const file = await telegram.getFile(fileId);
  if (file.file_path !== undefined && path.isAbsolute(file.file_path)) return { kind: 'localPath', filePath: file.file_path };
  return { kind: 'link', link: (await telegram.getFileLink(file)).toString() };
}

/**
 * @description Save the file `source` names at `destPath`: a `--local` server's file is copied from the local disk, giving up
 * when nothing comes for the per-attempt timeout (as the download's socket timeout does), a link is downloaded with retries. Failures are `DownloadError`s that name no path and no link.
 */
export async function fetchTelegramFile(source: TelegramFileSource, destPath: string, options: DownloadOptions): Promise<void> {
  if (source.kind === 'localPath') {
    await copyLocalBotApiFile(source.filePath, destPath, { timeoutMs: options.timeoutMs });
    return;
  }
  await downloadFile(source.link, destPath, options);
}
