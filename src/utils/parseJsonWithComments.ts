import type { JsonValue } from '../opencodePlugin/openCodeApi';

/** A string (kept as it is), or a comment (dropped). A string comes first, so `//` inside one is its text. */
const stringOrCommentPattern = /("(?:[^"\\]|\\.)*")|\/\/[^\n\r]*|\/\*[\s\S]*?\*\//g;
/** A string (kept as it is), or a comma with nothing but the end of its object or array after it (dropped). */
const stringOrTrailingCommaPattern = /("(?:[^"\\]|\\.)*")|,(?=\s*[\]}])/g;

/**
 * @description Read JSON as OpenCode reads its config: comments and trailing commas allowed. Throws a `SyntaxError` for any
 * other fault.
 */
export function parseJsonWithComments(text: string): JsonValue {
  const keepString = (_match: string, string: string | undefined) => string ?? '';
  return JSON.parse(text.replace(stringOrCommentPattern, keepString).replace(stringOrTrailingCommaPattern, keepString));
}
