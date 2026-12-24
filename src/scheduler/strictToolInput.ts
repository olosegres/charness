import { AsyncLocalStorage } from 'node:async_hooks';
import { z } from 'zod';
import { getEditDistance } from '../utils/editDistance';

/**
 * @description The input of a bot MCP tool: an object that REFUSES a key it does not list. A plain raw shape handed to
 * the MCP SDK is wrapped in a stripping object, so a misnamed key (`filePath` for `path`) vanished before the handler
 * saw it and the tool carried on without it — an attachment never sent, the call still answered "delivered". The type
 * is the registration contract (`ToolRegistrar`): a tool whose input is not strict does not compile.
 */
export type StrictToolInput<Shape extends z.ZodRawShape = z.ZodRawShape> = z.ZodObject<Shape, z.core.$strict>;

/** A key must hold, or be held by, an allowed key at least this long to count as a near match ("id" sits in "width"). */
const minHeldKeyLength = 3;

/** An allowed key that merely holds the unknown one counts only when it is at most this much longer (`message` → `messages`, not `file` → `as_file`). */
const maxHeldLengthGap = 1;

/** A typo of up to this share of the key's length counts as a near match. */
const typoLengthDivisor = 3;

/** The keys that carry a file's path; every attachment name below stands for whichever of them an input has. */
const attachmentPathKeys: readonly string[] = ['path', 'paths'];

/** What an agent calls a file's path when it is not `path` — the commonest wrong key, and no edit distance reaches it. */
const attachmentKeyAliases: ReadonlySet<string> = new Set([
  'file', 'files', 'filename', 'filenames', 'image', 'images', 'attachment', 'attachments',
]);

/** Case and separators carry no meaning to a human mis-typing a key (`asFile`, `as_file`, `AS-FILE`). */
function normalizeKey(key: string): string {
  return key.toLowerCase().replace(/[^a-z0-9]/g, '');
}


/** How near `allowedKey` is to `unknownKey` — lower is nearer; `null` = not a near match. Kinds do not mix: any exact beats any held beats any typo. */
function getKeyDistance(unknownKey: string, allowedKey: string): number | null {
  const unknown = normalizeKey(unknownKey);
  const allowed = normalizeKey(allowedKey);
  if (unknown.length === 0 || allowed.length === 0) return null;
  if (unknown === allowed) return 0;
  const shorterLength = Math.min(unknown.length, allowed.length);
  const isHeld = unknown.includes(allowed) || (allowed.includes(unknown) && allowed.length - unknown.length <= maxHeldLengthGap);
  if (shorterLength >= minHeldKeyLength && isHeld) {
    // Of several held keys the longest is the most specific (`filePaths` → `paths`, not `path`).
    return 1000 - shorterLength;
  }
  const typoDistance = getEditDistance(unknown, allowed);
  return typoDistance <= Math.floor(unknown.length / typoLengthDivisor) ? 2000 + typoDistance : null;
}

/**
 * @description The allowed key an unknown one was most likely meant to be — a usual name for an attachment (`file` →
 * `path`), a case/separator difference, a key that holds the other (`filePath` → `path`) or is one character longer
 * (`message` → `messages`), or a typo — or `undefined` when none is near.
 */
export function findClosestKey(unknownKey: string, allowedKeys: readonly string[]): string | undefined {
  if (attachmentKeyAliases.has(normalizeKey(unknownKey))) {
    const attachmentKey = allowedKeys.find((allowedKey) => attachmentPathKeys.includes(normalizeKey(allowedKey)));
    if (attachmentKey !== undefined) return attachmentKey;
  }
  let closestKey: string | undefined;
  let closestDistance = Infinity;
  for (const allowedKey of allowedKeys) {
    const distance = getKeyDistance(unknownKey, allowedKey);
    if (distance !== null && distance < closestDistance) {
      closestKey = allowedKey;
      closestDistance = distance;
    }
  }
  return closestKey;
}

/**
 * @description What the agent reads for an unknown key: each key named with a "did you mean" when one is near, then
 * every allowed key — the list alone lets it correct the call without another round trip.
 */
export function buildUnknownKeysMessage(unknownKeys: readonly string[], allowedKeys: readonly string[]): string {
  const sentences = unknownKeys.map((unknownKey) => {
    const closestKey = findClosestKey(unknownKey, allowedKeys);
    return closestKey === undefined
      ? `unknown key \`${unknownKey}\`.`
      : `unknown key \`${unknownKey}\` — did you mean \`${closestKey}\`?`;
  });
  return `${sentences.join(' ')} Allowed: ${allowedKeys.length > 0 ? allowedKeys.join(', ') : 'none'}.`;
}

/** The most unknown keys one diagnostic line names, and the longest a named key may be: an agent chose them, so the line stays bounded. */
const refusalLogMaxKeys = 10;
const refusalLogMaxKeyLength = 64;

/**
 * @name RefusalLogging
 * @description Where a refused call is reported, and whose call it was. The SDK checks a tool's input BEFORE any code
 * of the bot's runs, so the bot would never learn that a call was refused — a client that added a key of its own to
 * every call would fail every call with no trace on the operator's side.
 */
export interface RefusalLogging {
  toolName: string;
  /** Appends one diagnostic line; must not throw (a logger that does is ignored). */
  log: (line: string) => void;
}

/**
 * The context of the request being handled. The strict objects are module-level and shared by every request, so the
 * tool name and the logger travel with the request itself rather than with a schema.
 */
const refusalLogging = new AsyncLocalStorage<RefusalLogging>();

/** @description Run the handling of ONE tool call so that a refusal of its input is reported through `context`. */
export function runWithRefusalLogging<Result>(context: RefusalLogging, handleCall: () => Result): Result {
  return refusalLogging.run(context, handleCall);
}

/** One diagnostic line for the unknown keys of the call being handled; nothing outside {@link runWithRefusalLogging}. */
function logRefusedKeys(unknownKeys: readonly string[]): void {
  const context = refusalLogging.getStore();
  if (context === undefined) return;
  const shownKeys = unknownKeys
    .slice(0, refusalLogMaxKeys)
    .map((unknownKey) => (unknownKey.length > refusalLogMaxKeyLength ? `${unknownKey.slice(0, refusalLogMaxKeyLength)}…` : unknownKey));
  const hiddenCount = unknownKeys.length - shownKeys.length;
  const hiddenNote = hiddenCount > 0 ? ` (+${hiddenCount} more)` : '';
  try {
    context.log(`[scheduler-mcp] ${context.toolName} refused a call: unknown key(s) ${JSON.stringify(shownKeys)}${hiddenNote}`);
  } catch {
    // Reporting is best-effort: a failing logger must not turn the clear refusal below into another failure.
  }
}

/**
 * @description Close an object: a key outside `shape` is an error carrying {@link buildUnknownKeysMessage}, and a line
 * for the operator when it happens inside {@link runWithRefusalLogging}. Used for a tool's whole input and for every
 * object nested in it (an array item).
 */
export function createStrictToolInput<Shape extends z.ZodRawShape>(shape: Shape): StrictToolInput<Shape> {
  const allowedKeys = Object.keys(shape);
  return z.strictObject(shape, {
    error: (issue) => {
      if (issue.code !== 'unrecognized_keys') return undefined;
      logRefusedKeys(issue.keys);
      return buildUnknownKeysMessage(issue.keys, allowedKeys);
    },
  });
}

/**
 * @description The `error` of a union with a strict object among its members: zod reports a failed union as a bare
 * "Invalid input" with each member's issues inside, and the SDK shows an agent only the union's own message. Surfaces the
 * members' messages on ONE line, since the SDK adds the item's place once, at the end: an unknown key and a wrong value of a
 * key say what to mend, so while there are any, a member that did not fit at all is left out.
 */
export function getUnionRefusalMessage(issue: z.core.$ZodRawIssue<z.core.$ZodIssueInvalidUnion>): string {
  const memberIssues = issue.errors.flat();
  const keyIssues = memberIssues.filter((memberIssue) => memberIssue.code === 'unrecognized_keys' || memberIssue.path.length > 0);
  return (keyIssues.length > 0 ? keyIssues : memberIssues)
    .map(({ path, message }) => (path.length > 0 ? `\`${path.join('.')}\`: ${message}` : message))
    .join('; ');
}

/**
 * @description Whether a parsed JSON value holds more than `maxElements` array elements and object keys, at any depth; stops
 * counting there. The count is the one the SDK makes of a call's arguments, for a value the SDK has seen only as a string.
 */
export function checkHasMoreElementsThan(value: unknown, maxElements: number): boolean {
  let elementCount = 0;
  const pendingValues: unknown[] = [value];
  while (pendingValues.length > 0) {
    const pendingValue = pendingValues.pop();
    if (typeof pendingValue !== 'object' || pendingValue === null) continue;
    const children: unknown[] = Array.isArray(pendingValue) ? pendingValue : Object.values(pendingValue);
    elementCount += children.length;
    if (elementCount > maxElements) return true;
    for (const child of children) pendingValues.push(child);
  }
  return false;
}
