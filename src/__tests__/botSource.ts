/**
 * @description Helpers for the structural wiring tests of `bot.ts`: the handlers live in the side-effecting entrypoint and
 * depend on Telegram, download and transcription I/O, so a test reads the SOURCE to lock the seams between pure pieces.
 * Not a test file (it matches no test glob).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import assert from 'node:assert/strict';
import ts from 'typescript';

export const botSource = fs.readFileSync(path.join(__dirname, '..', 'bot.ts'), 'utf8');

/** The source from `startMarker` up to (not including) the next `endMarker`. */
export function getSourceSlice(startMarker: string, endMarker: string): string {
  const startIdx = botSource.indexOf(startMarker);
  assert.notEqual(startIdx, -1, `${startMarker} must exist in bot.ts`);
  const endIdx = botSource.indexOf(endMarker, startIdx + startMarker.length);
  assert.notEqual(endIdx, -1, `${endMarker} must follow ${startMarker} in bot.ts`);
  return botSource.slice(startIdx, endIdx);
}

/** A top-level function's body — up to the next top-level declaration. */
export function getFunctionBody(name: string): string {
  const startIdx = botSource.search(new RegExp(`\\n(?:export )?(?:async )?function ${name}\\(`));
  assert.notEqual(startIdx, -1, `${name} must exist in bot.ts`);
  const after = botSource.slice(startIdx + 1);
  const nextDeclMatch = after.search(/\n(?:async function|function) /);
  return after.slice(0, nextDeclMatch === -1 ? undefined : nextDeclMatch);
}

/** Whatever is read of it or called on it gives it again. */
const nothing: unknown = new Proxy((): unknown => nothing, { get: () => nothing });

/** The names a top-level statement declares: a function's, a constant's. */
function getDeclaredNames(statement: ts.Statement): string[] {
  if (ts.isFunctionDeclaration(statement)) return [statement.name?.text ?? ''];
  return ts.isVariableStatement(statement) ? statement.declarationList.declarations.map(({ name }) => (ts.isIdentifier(name) ? name.text : '')) : [];
}

/**
 * The top-level functions (and constants) `names` of `bot.ts` as they stand there, to be run: they call each other, what `scope` names is
 * taken from it, and anything else they reach for does nothing.
 */
export function createBotFunctions<Name extends string, Args extends unknown[]>(names: readonly Name[], scope: Record<string, unknown>): Record<Name, (...args: Args) => void> {
  const file = ts.createSourceFile('bot.ts', botSource, ts.ScriptTarget.ES2022);
  const functions = file.statements.filter((statement) => getDeclaredNames(statement).some((declared) => names.some((name) => name === declared)));
  assert.equal(functions.length, names.length, `${names.join(', ')} must exist in bot.ts`);
  const { outputText } = ts.transpileModule(functions.map((statement) => statement.getText(file)).join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022 } });
  const world = new Proxy(scope, {
    has: (known, name) => name in known || !(name in globalThis || names.some((functionName) => functionName === name)),
    get: (known, name) => (typeof name === 'symbol' || name in known ? known[name.toString()] : nothing),
  });
  return new Function('world', `with (world) { ${outputText}\nreturn { ${names.join(', ')} }; }`)(world);
}
