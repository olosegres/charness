/**
 * @description The ONE way a message names a command of `charness runners` (`charness runners wait mac-223`, in backticks): what remote-run tells the user
 * to type next always reads in the current form.
 */

/** @description `` `charness runners <words…>` `` */
export function formatRunnersCommand(...words: readonly string[]): string {
  return `\`${['charness runners', ...words].join(' ')}\``;
}
