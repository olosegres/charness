/** @description What went wrong, in the words of whoever threw it. */
export function getErrorText(error: unknown): string {
  return error instanceof Error ? error.message : `${error}`;
}
