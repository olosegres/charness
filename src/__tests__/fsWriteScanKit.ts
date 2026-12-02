/**
 * @description The syntax-tree scans behind `liveDataDirAccess.test.ts`, on the TypeScript compiler API (no line patterns: a call split
 * across lines, an alias, a cast or a computed key reads the same to the parser):
 *
 * - {@link getDirectFsWrites}: where a source file changes the file system with `node:fs` itself instead of the data-dir guard
 *   (`dataDirFs`) — a write call on any binding of `fs` / `fs/promises` (namespace, default, `promises as X`, `require`, an alias by
 *   any name) or on its `.promises`, by name or by computed key; a call of a named-imported write function; an open that is not
 *   read-only; and the module, its `.promises` or a write function used as a value (passed, assigned, spread, cast), which would let
 *   another module write with it; and the module's name anywhere but the specifier of such an import or `require` (a
 *   `process.getBuiltinModule('fs')`, `createRequire(…)('fs')` or `module.require('fs')` hands out the module unseen).
 * - {@link getDataDirReads}: where a test reads the data dir the environment gives it (`process.env.DATA_DIR`, `resolveDataDir()`)
 *   instead of the one helper that checks the test owns it.
 *
 * Matches neither runner glob; imported by `liveDataDirAccess.test.ts`.
 */

import ts from 'typescript';

/** The module names that are `node:fs`. */
const fsModuleSpecifiers = new Set(['fs', 'node:fs', 'fs/promises', 'node:fs/promises']);

/** `node:fs` functions (callback, sync and promise forms share these names) that change the file system or write to a descriptor. */
export const fsWriteFunctionNames: ReadonlySet<string> = new Set([
  'writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'rm', 'rmSync', 'unlink', 'unlinkSync', 'rename', 'renameSync',
  'mkdir', 'mkdirSync', 'mkdtemp', 'mkdtempSync', 'rmdir', 'rmdirSync', 'createWriteStream', 'copyFile', 'copyFileSync', 'cp', 'cpSync',
  'symlink', 'symlinkSync', 'link', 'linkSync', 'chmod', 'chmodSync', 'lchmod', 'lchmodSync', 'fchmod', 'fchmodSync', 'chown', 'chownSync',
  'lchown', 'lchownSync', 'fchown', 'fchownSync', 'truncate', 'truncateSync', 'ftruncate', 'ftruncateSync', 'utimes', 'utimesSync',
  'lutimes', 'lutimesSync', 'futimes', 'futimesSync', 'write', 'writeSync', 'writev', 'writevSync', 'WriteStream',
]);
/** Opens: a write only when their flags are not a literal read-only one. */
const openFunctionNames = new Set(['open', 'openSync']);
/** The flags of an open that only reads. */
const readOnlyOpenFlags = new Set(['r', 'rs', 'sr']);
const promisesMemberName = 'promises';
/** An open whose flags are not a literal says, on one of its lines, that it only reads; the scan takes its word — on an open only. */
export const readOnlyOpenMarker = '// read-only open';

/** @description The 1-based line `node` starts on. */
function getLine(sourceFile: ts.SourceFile, node: ts.Node): number {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
}

/** @description Is `node` a `require('<fs>')` call? */
function checkIsFsRequire(node: ts.Node): node is ts.CallExpression {
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require'
    && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0]) && fsModuleSpecifiers.has(node.arguments[0].text);
}

/**
 * @description Is the string `node` the module specifier of an import, an `import x = require(…)`, an `export … from`, a `require(…)`
 * or an `import(…)` — the forms the scan reads (or reports) itself? Any other place that names `node:fs` hands the module to code the
 * scan does not follow (`process.getBuiltinModule('fs')`, `createRequire(…)('fs')`, `module.require('fs')`).
 */
function checkIsReadModuleSpecifier(node: ts.StringLiteralLike): boolean {
  const parent = node.parent;
  if ((ts.isImportDeclaration(parent) || ts.isExportDeclaration(parent)) && parent.moduleSpecifier === node) return true;
  if (ts.isExternalModuleReference(parent) || (ts.isModuleDeclaration(parent) && parent.name === node)) return true;
  return ts.isCallExpression(parent) && parent.arguments[0] === node
    && (parent.expression.kind === ts.SyntaxKind.ImportKeyword || checkIsFsRequire(parent));
}

/** @description Is `node` inside a type (`typeof fs`, `Pick<typeof fs, …>`) — no value use? */
function checkIsInType(node: ts.Node): boolean {
  for (let current: ts.Node | undefined = node.parent; current !== undefined; current = current.parent) {
    if (ts.isTypeNode(current) && !ts.isExpressionWithTypeArguments(current)) return true;
    if (ts.isStatement(current)) return false;
  }
  return false;
}

/** @description The expression a value really is in: parentheses and `!` around `node` are seen through. */
function getOuterExpression(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current.parent) || ts.isNonNullExpression(current.parent)) current = current.parent;
  return current;
}

/** @description The member name an access reads: a name, or a literal key; `null` for a computed one. */
function getAccessedMemberName(access: ts.PropertyAccessExpression | ts.ElementAccessExpression): string | null {
  if (ts.isPropertyAccessExpression(access)) return access.name.text;
  return ts.isStringLiteralLike(access.argumentExpression) ? access.argumentExpression.text : null;
}

/**
 * @description Every direct `node:fs` write of `sourceText` as `<line>: <what>: <the line's code>`, in source order. Comments and strings
 * (a hook script built as text, which another process runs) are not code to the parser and never count.
 */
export function getDirectFsWrites(sourceText: string, fileName = 'scanned.ts'): string[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines = sourceText.split('\n');
  const findings: Array<{ line: number; text: string }> = [];
  const report = (node: ts.Node, what: string): void => {
    const line = getLine(sourceFile, node);
    findings.push({ line, text: `${line}: ${what}: ${lines[line - 1].trim()}` });
  };
  /** Local name → the module (`null`) or the fs function it names. */
  const bindings = new Map<string, string | null>();
  const declarationNames = new Set<ts.Node>();
  const usedMarkerLines = new Set<number>();

  const addBinding = (name: ts.Identifier, fsName: string | null): void => {
    bindings.set(name.text, fsName);
    declarationNames.add(name);
  };
  /** `{ writeFileSync, promises: fsp }` of the module: each element named as a binding of what it takes. */
  const addNamedBindings = (elements: ReadonlyArray<{ propertyName?: ts.Node; name: ts.Node }>): void => {
    for (const element of elements) {
      if (!ts.isIdentifier(element.name)) continue;
      const imported = element.propertyName && (ts.isIdentifier(element.propertyName) || ts.isStringLiteral(element.propertyName))
        ? element.propertyName.text
        : element.name.text;
      if (imported === promisesMemberName || imported === 'default') addBinding(element.name, null);
      else if (fsWriteFunctionNames.has(imported) || openFunctionNames.has(imported)) addBinding(element.name, imported);
      else declarationNames.add(element.name);
    }
  };

  const collectBindings = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier) && fsModuleSpecifiers.has(node.moduleSpecifier.text)) {
      const clause = node.importClause;
      if (clause && !clause.isTypeOnly) {
        if (clause.name) addBinding(clause.name, null);
        if (clause.namedBindings && ts.isNamespaceImport(clause.namedBindings)) addBinding(clause.namedBindings.name, null);
        if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) addNamedBindings(clause.namedBindings.elements.filter((element) => !element.isTypeOnly));
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)
      && ts.isStringLiteral(node.moduleReference.expression) && fsModuleSpecifiers.has(node.moduleReference.expression.text)) {
      addBinding(node.name, null);
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier) && fsModuleSpecifiers.has(node.moduleSpecifier.text)) {
      report(node, 'node:fs re-exported');
    } else if (ts.isVariableDeclaration(node) && node.initializer && checkIsFsRequire(node.initializer)) {
      if (ts.isIdentifier(node.name)) addBinding(node.name, null);
      else if (ts.isObjectBindingPattern(node.name)) addNamedBindings(node.name.elements);
      else report(node, 'node:fs required into a pattern the scan cannot read');
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [specifier] = node.arguments;
      if (specifier && ts.isStringLiteralLike(specifier) && fsModuleSpecifiers.has(specifier.text)) report(node, 'node:fs imported at run time');
    }
    ts.forEachChild(node, collectBindings);
  };
  collectBindings(sourceFile);

  /** An open called with flags that only read (none, a read-only literal, or the marker on its lines) passes; anything else is a write. */
  const checkOpenUse = (callee: ts.Expression, fsName: string): void => {
    const outer = getOuterExpression(callee);
    const call = outer.parent;
    if (!ts.isCallExpression(call) || call.expression !== outer) {
      report(callee, `node:fs ${fsName} handed over as a value`);
      return;
    }
    const flags = call.arguments[1];
    if (flags === undefined || (ts.isStringLiteralLike(flags) && readOnlyOpenFlags.has(flags.text))) return;
    const firstLine = getLine(sourceFile, call);
    const lastLine = sourceFile.getLineAndCharacterOfPosition(call.getEnd()).line + 1;
    for (let line = firstLine; line <= lastLine; line++) {
      if (lines[line - 1].includes(readOnlyOpenMarker)) {
        usedMarkerLines.add(line);
        return;
      }
    }
    report(callee, `node:fs ${fsName} that may write`);
  };
  /** The module (or its `.promises`) used at `expression`: only a read member passes. */
  const checkModuleUse = (expression: ts.Expression): void => {
    const outer = getOuterExpression(expression);
    const access = outer.parent;
    if (!(ts.isPropertyAccessExpression(access) || ts.isElementAccessExpression(access)) || access.expression !== outer) {
      report(expression, 'node:fs handed over as a value');
      return;
    }
    const memberName = getAccessedMemberName(access);
    if (memberName === null) report(access, 'node:fs member by a computed key');
    else if (memberName === promisesMemberName) checkModuleUse(access);
    else if (fsWriteFunctionNames.has(memberName)) report(access, `node:fs ${memberName}`);
    else if (openFunctionNames.has(memberName)) checkOpenUse(access, memberName);
  };

  const visitUses = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && bindings.has(node.text) && !declarationNames.has(node)) {
      const parent = node.parent;
      const isMemberName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
        || ((ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isPropertySignature(parent)) && parent.name === node)
        || ts.isQualifiedName(parent) || ts.isImportSpecifier(parent) || ts.isBindingElement(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent);
      if (!isMemberName && !checkIsInType(node)) {
        const fsName = bindings.get(node.text) ?? null;
        if (fsName === null) checkModuleUse(node);
        else if (openFunctionNames.has(fsName)) checkOpenUse(node, fsName);
        else report(node, `node:fs ${fsName}`);
      }
    } else if (checkIsFsRequire(node) && !ts.isVariableDeclaration(node.parent)) {
      checkModuleUse(node);
    } else if (ts.isStringLiteralLike(node) && fsModuleSpecifiers.has(node.text) && !checkIsReadModuleSpecifier(node) && !checkIsInType(node)) {
      report(node, 'node:fs named outside an import or require the scan reads');
    }
    ts.forEachChild(node, visitUses);
  };
  visitUses(sourceFile);

  lines.forEach((lineText, index) => {
    const line = index + 1;
    if (!lineText.includes(readOnlyOpenMarker) || usedMarkerLines.has(line)) return;
    findings.push({ line, text: `${line}: the read-only open marker on a line with no open that needs it: ${lineText.trim()}` });
  });
  return findings.sort((left, right) => left.line - right.line).map((finding) => finding.text);
}

/** The names a saved copy of the environment's `DATA_DIR` goes by, so a test can put it back. */
const savedValueNamePattern = /^(saved|previous|original)/i;

/** @description Is `expression` read only to be saved — the value of a variable or a property named `saved…` / `previous…` / `original…`? */
function checkIsSavedCopy(expression: ts.Expression): boolean {
  const outer = getOuterExpression(expression);
  const parent = outer.parent;
  let target: ts.Node | null = null;
  if (ts.isVariableDeclaration(parent) && parent.initializer === outer) target = parent.name;
  else if (ts.isBinaryExpression(parent) && parent.right === outer && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken) target = parent.left;
  while (target !== null && (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target))) target = target.expression;
  return target !== null && ts.isIdentifier(target) && savedValueNamePattern.test(target.text);
}

/**
 * @description Where a test reads the environment's data dir — `process.env.DATA_DIR` (anything but a write to it or a saved copy for
 * putting it back) or a call of `resolveDataDir()` — as `<line>: <the line's code>`.
 */
export function getDataDirReads(sourceText: string, fileName = 'scanned.test.ts'): string[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines = sourceText.split('\n');
  const findings: string[] = [];
  const visit = (node: ts.Node): void => {
    const isEnvRead = (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node))
      && getAccessedMemberName(node) === 'DATA_DIR'
      && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'env'
      && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'process';
    if (isEnvRead) {
      const outer = getOuterExpression(node);
      const parent = outer.parent;
      const isWrite = (ts.isBinaryExpression(parent) && parent.left === outer && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken)
        || ts.isDeleteExpression(parent);
      if (!isWrite && !checkIsSavedCopy(node)) findings.push(`${getLine(sourceFile, node)}: ${lines[getLine(sourceFile, node) - 1].trim()}`);
    } else if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'resolveDataDir') {
      findings.push(`${getLine(sourceFile, node)}: ${lines[getLine(sourceFile, node) - 1].trim()}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}
