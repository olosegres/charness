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
 * - {@link getDataDirReads}: where a test reads the data dir the environment gives it (`DATA_DIR` from `process.env` or an alias of
 *   it, destructured, or saved and then used; a resolver call such as `resolveDataDir()` or `lockPath()`) instead of the one helper
 *   that checks the test owns it, and where it resolves a file of the environment's config folder (`getInstanceSettingsPath()` with
 *   no `env` of its own).
 *
 * Out of reach of both: a write a CHILD process makes (a shell redirect, `mkfifo`, `tar -C`, `rsync`, an installer). The rule
 * (`dataDirFs.ts`): such a child runs only after a guarded write of its target folder; a reviewer looks for it by hand.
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

const dataDirVariableName = 'DATA_DIR';
/**
 * Calls that resolve the data dir from the environment (`DATA_DIR`, else the default under `$HOME`) whatever they are handed: the
 * OpenCode server's credential file and ownership record live there (the ownership path's argument is only the base a relative
 * `DATA_DIR` is resolved against).
 */
const dataDirResolverNames = new Set([
  'resolveDataDir', 'resolveOwnDataDirectory', 'lockPath', 'getOpenCodeServerCredentialFilePath', 'getDefaultOpenCodeOwnershipFilePath',
]);
/**
 * Calls that resolve a folder of the account under the home they are handed — under `$HOME`, the live bot's, when they are handed
 * none — by the index of that argument: the default data dir, the default Claude login, the global config and the runners' files.
 */
const homeArgumentIndexes = new Map([
  ['resolveDefaultDataDir', 0], ['resolveHomeClaudeDir', 0], ['signOutDefaultClaudeLogin', 0], ['getRunnersConfigPath', 0], ['resolveGlobalConfigEnvPath', 0],
]);
/** The hub's paths (`createHubContext`): its folder and `authorized_keys` come from the overrides, else from `homeDir`, else `$HOME`. */
const hubContextFactoryName = 'createHubContext';
/**
 * The paths of the config folder's files, by the index of their `env` argument: called without one (or with `process.env`), they
 * resolve beside the `.env` of the environment — run without the global setup, the live bot's `~/.config/charness/`.
 */
const configDirPathEnvArgumentIndexes = new Map([['getInstanceSettingsPath', 0], ['getSttConfigPath', 0], ['getConfigDirFilePath', 1], ['getConfigDirectory', 0]]);
const equalityOperators = new Set([
  ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);

/** @description `expression` with the parentheses, `!` and casts around it taken off. */
function getInnerExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  while (ts.isParenthesizedExpression(current) || ts.isNonNullExpression(current) || ts.isAsExpression(current)) current = current.expression;
  return current;
}

/** @description Is `node` the left side of a plain `=`? */
function checkIsAssignedTo(node: ts.Expression): boolean {
  const outer = getOuterExpression(node);
  const parent = outer.parent;
  return ts.isBinaryExpression(parent) && parent.left === outer && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
}

/** @description Does the object literal `overrides` name `propertyName`? */
function checkHasProperty(overrides: ts.ObjectLiteralExpression, propertyName: string): boolean {
  return overrides.properties.some((property) => property.name !== undefined
    && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === propertyName);
}

/** @description Does `createHubContext(…)` resolve the hub's folder or `authorized_keys` under `$HOME`? An overrides variable is trusted. */
function checkIsHubContextUnderHome(call: ts.CallExpression): boolean {
  const overrides = call.arguments[0];
  if (overrides === undefined) return true;
  const inner = getInnerExpression(overrides);
  if (!ts.isObjectLiteralExpression(inner)) return false;
  if (checkHasProperty(inner, 'homeDir')) return false;
  return !checkHasProperty(inner, 'dir') || !checkHasProperty(inner, 'authorizedKeysPath');
}

/** @description The name a call calls: `name(…)` or `anything.name(…)`. */
function getCalledName(call: ts.CallExpression): string | null {
  if (ts.isIdentifier(call.expression)) return call.expression.text;
  return ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : null;
}

/**
 * @description Where a test reads the environment's data dir, as `<line>: <the line's code>`: `DATA_DIR` read from `process.env` or from
 * a variable bound to it (`const env = process.env`, `const { ...env } = process.env`), destructured out of it, or copied into a
 * variable that is then used for anything but putting it back (`process.env.DATA_DIR = saved`, a comparison with `undefined`); a
 * call that resolves it — `resolveDataDir()`, `resolveOwnDataDirectory()`, `lockPath()`, the OpenCode server's credential and
 * ownership paths; a folder of the account resolved under `$HOME` — `resolveDefaultDataDir()`, `resolveHomeClaudeDir()`,
 * `signOutDefaultClaudeLogin()`, `getRunnersConfigPath()`, `resolveGlobalConfigEnvPath()` handed no home, `createHubContext()`
 * without its folder and `authorizedKeysPath` (or a `homeDir`); and a path in the config folder of the environment — `getInstanceSettingsPath()`, `getSttConfigPath()`, `getConfigDirFilePath()`,
 * `getConfigDirectory()` handed no `env` of their own.
 */
export function getDataDirReads(sourceText: string, fileName = 'scanned.test.ts'): string[] {
  const sourceFile = ts.createSourceFile(fileName, sourceText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const lines = sourceText.split('\n');
  const findings: Array<{ line: number; text: string }> = [];
  const report = (node: ts.Node, what = ''): void => {
    const line = getLine(sourceFile, node);
    findings.push({ line, text: `${line}: ${what}${lines[line - 1].trim()}` });
  };

  const envAliases = new Set<string>();
  const checkIsProcessEnv = (expression: ts.Expression): boolean => {
    const inner = getInnerExpression(expression);
    if (ts.isIdentifier(inner)) return envAliases.has(inner.text);
    return ts.isPropertyAccessExpression(inner) && inner.name.text === 'env' && ts.isIdentifier(inner.expression) && inner.expression.text === 'process';
  };
  /** Every name bound to `process.env` — an alias of an alias too, so the walk repeats until it finds no new one. */
  const collectEnvAliases = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && node.initializer && checkIsProcessEnv(node.initializer)) {
      if (ts.isIdentifier(node.name)) envAliases.add(node.name.text);
      else if (ts.isObjectBindingPattern(node.name)) {
        for (const element of node.name.elements) if (element.dotDotDotToken && ts.isIdentifier(element.name)) envAliases.add(element.name.text);
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left) && checkIsProcessEnv(node.right)) {
      envAliases.add(node.left.text);
    }
    ts.forEachChild(node, collectEnvAliases);
  };
  for (let aliasCount = -1; aliasCount !== envAliases.size;) {
    aliasCount = envAliases.size;
    collectEnvAliases(sourceFile);
  }

  /** The variables a `DATA_DIR` read was copied into, each to be checked for a use other than putting it back. */
  const savedCopyNames = new Set<string>();
  const savedCopyNodes = new Set<ts.Node>();
  const visitReads = (node: ts.Node): void => {
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && getAccessedMemberName(node) === dataDirVariableName
      && checkIsProcessEnv(node.expression)) {
      const outer = getOuterExpression(node);
      const parent = outer.parent;
      if (checkIsAssignedTo(node) || ts.isDeleteExpression(parent)) {
        // A write to it, or its delete.
      } else if (ts.isVariableDeclaration(parent) && parent.initializer === outer && ts.isIdentifier(parent.name)) {
        savedCopyNames.add(parent.name.text);
        savedCopyNodes.add(parent.name);
      } else if (ts.isBinaryExpression(parent) && parent.right === outer && parent.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(parent.left)) {
        savedCopyNames.add(parent.left.text);
        savedCopyNodes.add(parent.left);
      } else {
        report(node);
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer && checkIsProcessEnv(node.initializer) && ts.isObjectBindingPattern(node.name)) {
      for (const element of node.name.elements) {
        const boundName = element.propertyName ?? element.name;
        if (!element.dotDotDotToken && (ts.isIdentifier(boundName) || ts.isStringLiteral(boundName)) && boundName.text === dataDirVariableName) report(element, 'destructured: ');
      }
    } else if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isObjectLiteralExpression(node.left) && checkIsProcessEnv(node.right)) {
      for (const property of node.left.properties) {
        if (property.name && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === dataDirVariableName) report(property, 'destructured: ');
      }
    } else if (ts.isCallExpression(node)) {
      const calledName = getCalledName(node);
      const homeArgumentIndex = calledName === null ? undefined : homeArgumentIndexes.get(calledName);
      if (calledName !== null && dataDirResolverNames.has(calledName)) report(node);
      else if (homeArgumentIndex !== undefined && node.arguments[homeArgumentIndex] === undefined) report(node, 'under $HOME: ');
      else if (calledName === hubContextFactoryName && checkIsHubContextUnderHome(node)) report(node, 'under $HOME: ');
      const envArgumentIndex = calledName === null ? undefined : configDirPathEnvArgumentIndexes.get(calledName);
      const envArgument = envArgumentIndex === undefined ? undefined : node.arguments[envArgumentIndex];
      if (envArgumentIndex !== undefined && (envArgument === undefined || checkIsProcessEnv(envArgument))) report(node, 'the config folder of the environment: ');
    }
    ts.forEachChild(node, visitReads);
  };
  visitReads(sourceFile);

  /** A saved copy may be declared, put back into the environment, and compared with `undefined` — nothing else. */
  const checkIsRestoreUse = (identifier: ts.Identifier): boolean => {
    if (savedCopyNodes.has(identifier)) return true;
    const parent = identifier.parent;
    if (ts.isVariableDeclaration(parent) && parent.name === identifier && parent.initializer === undefined) return true;
    const outer = getOuterExpression(identifier);
    const outerParent = outer.parent;
    if (ts.isBinaryExpression(outerParent) && outerParent.right === outer && outerParent.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
      const target = getInnerExpression(outerParent.left);
      return (ts.isPropertyAccessExpression(target) || ts.isElementAccessExpression(target)) && getAccessedMemberName(target) === dataDirVariableName
        && checkIsProcessEnv(target.expression);
    }
    if (ts.isBinaryExpression(outerParent) && equalityOperators.has(outerParent.operatorToken.kind)) {
      const other = getInnerExpression(outerParent.left === outer ? outerParent.right : outerParent.left);
      return ts.isIdentifier(other) && other.text === 'undefined';
    }
    return false;
  };
  const visitSavedCopyUses = (node: ts.Node): void => {
    if (ts.isIdentifier(node) && savedCopyNames.has(node.text)) {
      const parent = node.parent;
      const isMemberName = (ts.isPropertyAccessExpression(parent) && parent.name === node) || (ts.isPropertyAssignment(parent) && parent.name === node);
      if (!isMemberName && !checkIsInType(node) && !checkIsRestoreUse(node)) report(node, `the saved copy ${node.text} used for more than putting it back: `);
    }
    ts.forEachChild(node, visitSavedCopyUses);
  };
  visitSavedCopyUses(sourceFile);
  return findings.sort((left, right) => left.line - right.line).map((finding) => finding.text);
}
