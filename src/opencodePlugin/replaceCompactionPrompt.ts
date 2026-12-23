/**
 * @description Puts our prompt where OpenCode's own stands in a request: the LAST text that begins with one of its two
 * openings. OpenCode appends its prompt after the hooks, so this can only be done on the request it built.
 */

/** How OpenCode's own compaction prompts begin (first summary, and the update of one). */
export const openCodeSummaryOpenings: readonly string[] = [
  'You MUST summarize the conversation above',
  'Update the existing checkpoint in the conversation above',
];

type Path = Array<string | number>;

/** An array or a plain object: what a request is made of. Anything else (bytes, a URL) is left as it is. */
function checkIsWalkable(value: unknown): value is object {
  if (Array.isArray(value)) return true;
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function findLastPrompt(value: unknown, path: Path): Path | null {
  if (typeof value === 'string') return openCodeSummaryOpenings.some((opening) => value.startsWith(opening)) ? path : null;
  if (!checkIsWalkable(value)) return null;
  const entries: Array<[string | number, unknown]> = Array.isArray(value) ? [...value.entries()] : Object.entries(value);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const [key, child] = entries[index];
    const found = findLastPrompt(child, [...path, key]);
    if (found) return found;
  }
  return null;
}

/** A copy of `container` with the value at `path` replaced, copying only what it goes through: the request the server holds stays as it was. */
function createWithValueAt(container: object, path: Path, replacement: string): object {
  const [key, ...rest] = path;
  const copy: object = Object.assign(Array.isArray(container) ? [] : {}, container);
  Reflect.set(copy, key, rest.length === 0 ? replacement : createWithValueAt(Reflect.get(container, key), rest, replacement));
  return copy;
}

/** @description `request` with `prompt` in place of OpenCode's; `null` when it holds no prompt of OpenCode. */
export function createWithReplacedPrompt(request: object, prompt: string): object | null {
  const path = findLastPrompt(request, []);
  return path && path.length > 0 ? createWithValueAt(request, path, prompt) : null;
}
