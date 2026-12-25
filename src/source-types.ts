// SPDX-FileCopyrightText: 2026 zydo and other agent-readable-ts contributors
// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import type { TypeSignatureMap, ParamTypeInfo } from "./model.js";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import { dirname, resolve, join } from "node:path";

import type * as TS from "typescript";

type TsApi = typeof TS;

let _ts: TsApi | null | undefined;

interface ImportBinding {
  specifier: string;
  exportName: string;
  namespace: boolean;
}

function getTs(): TsApi | null {
  if (_ts === undefined) {
    try {
      _ts = createRequire(import.meta.url)("typescript") as TsApi; /* node:coverage disable */
    } catch {
      _ts = null;
    } /* node:coverage enable */
  }
  return _ts;
}

function extractParams(params: readonly TS.ParameterDeclaration[]): ParamTypeInfo[] {
  return params.map((p) => ({
    name: p.name.getText(),
    type: p.type ? p.type.getText().replace(/\s+/g, " ").trim() : "any",
  }));
}

function isPrivateMember(ts: TsApi, node: unknown): boolean {
  const modifiers = (node as { modifiers?: unknown[] }).modifiers;
  return !!modifiers?.some((m) => (m as { kind: number }).kind === ts.SyntaxKind.PrivateKeyword);
}

function markDeclaredMember(result: TypeSignatureMap, name: string): void {
  result.declaredMembers ??= new Set<string>();
  result.declaredMembers.add(name);
}

function mergeDeclaredMembers(target: TypeSignatureMap, source: TypeSignatureMap): void {
  if (!source.declaredMembers) return;
  target.declaredMembers ??= new Set<string>();
  for (const name of source.declaredMembers) {
    target.declaredMembers.add(name);
  }
}

type InstanceDeclaration = TS.ClassDeclaration | TS.InterfaceDeclaration;

function visitClass(
  ts: TsApi,
  decl: InstanceDeclaration,
  result: TypeSignatureMap,
  functions: Map<string, TS.FunctionDeclaration>,
): void {
  for (const member of decl.members) {
    if (!member.name || isPrivateMember(ts, member)) continue;
    // Only the instance prototype is rendered. A static overload may have
    // the same name but a different signature (e.g. EventEmitter.once).
    if (ts.canHaveModifiers(member) && ts.getModifiers(member)?.some(m => m.kind === ts.SyntaxKind.StaticKeyword)) continue;
    const name = member.name.getText();
    if (result.has(name)) continue;

    let signature: TS.SignatureDeclaration | undefined;
    if (ts.isMethodDeclaration(member) || ts.isMethodSignature(member) || ts.isGetAccessorDeclaration(member)) {
      signature = member;
    } else if (ts.isPropertyDeclaration(member) || ts.isPropertySignature(member)) {
      // A runtime prototype method can be declared as a readonly function field.
      let type = member.type;
      while (type && ts.isParenthesizedTypeNode(type)) type = type.type;
      if (type && ts.isFunctionTypeNode(type)) signature = type;
      if (type && ts.isTypeQueryNode(type)) signature = functions.get(type.exprName.getText());
    } else {
      continue;
    }
    markDeclaredMember(result, name);
    if (signature) {
      result.set(name, {
        params: extractParams(signature.parameters),
        returnType: signature.type?.getText().replace(/\s+/g, " ").trim() ?? null,
      });
    }
  }
}

// ── module resolution helpers ──────────────────────────────────────────────────

function makeResolutionHost() {
  return {
    fileExists(path: string): boolean {
      return existsSync(path);
    },
    readFile(path: string): string | undefined {
      try {
        return readFileSync(path, "utf-8"); /* node:coverage disable */
      } catch {
        return undefined;
      } /* node:coverage enable */
    },
    directoryExists(path: string): boolean {
      try {
        return existsSync(path) && statSync(path).isDirectory(); /* node:coverage disable */
      } catch {
        return false;
      } /* node:coverage enable */
    },
    getCurrentDirectory(): string {
      return process.cwd();
    },
  };
}

function tryTsResolve(ts: TsApi, specifier: string, fromFile: string): string | null {
  const host = makeResolutionHost();
  for (const kind of [ts.ModuleResolutionKind.Node10, ts.ModuleResolutionKind.Node16]) {
    const result = ts.resolveModuleName(specifier, fromFile, { moduleResolution: kind }, host);
    if (result.resolvedModule?.resolvedFileName) {
      return result.resolvedModule.resolvedFileName;
    }
  }
  return null;
}

function resolveDirectPackageTypes(packageName: string, fromDir: string): string | null {
  const pkgJsonPath = resolve(fromDir, "package.json");
  if (!existsSync(pkgJsonPath)) return null;

  try {
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
      name?: unknown;
      types?: unknown;
      typings?: unknown;
    };
    if (pkg.name !== packageName) return null;
    const typesPath =
      (typeof pkg.types === "string" && pkg.types) ||
      (typeof pkg.typings === "string" && pkg.typings);
    if (!typesPath) return null;
    const absoluteTypesPath = resolve(dirname(pkgJsonPath), typesPath);
    return existsSync(absoluteTypesPath) ? absoluteTypesPath : null;
  } catch {
    return null;
  }
}

function resolveNodeSpecifier(specifier: string, fromFile: string): string | null {
  const nodeMatch = /^node:(.+)$/.exec(specifier);
  if (!nodeMatch) return null;
  const moduleName = nodeMatch[1];
  for (const searchDir of getSearchDirs(fromFile)) {
    const dtsPath = resolve(searchDir, "node_modules", "@types", "node", `${moduleName}.d.ts`);
    if (existsSync(dtsPath)) return dtsPath;
  }
  return null;
}

/**
 * Resolve a `node:<module>` builtin to its `@types/node` declaration file,
 * searching upward from `fromDir`. Returns `null` when `@types/node` is absent.
 */
export function resolveBuiltinTypesPath(modulePath: string, fromDir: string = process.cwd()): string | null {
  // getSearchDirs walks up from the file's directory, so anchor a virtual file in fromDir.
  return resolveNodeSpecifier(modulePath, resolve(fromDir, "__resolve__.ts"));
}

function resolveRelativeSpecifier(specifier: string, fromFile: string): string | null {
  if (!specifier.startsWith(".")) return null;
  const dir = dirname(fromFile);
  for (const ext of [".d.ts", ".d.mts", ".ts", ".tsx"]) {
    const p = resolve(dir, specifier + ext);
    if (existsSync(p)) return p;
  }
  for (const ext of [".d.ts", ".d.mts"]) {
    const p = resolve(dir, specifier, "index" + ext);
    if (existsSync(p)) return p;
  }
  return null;
}

function resolveModulePath(ts: TsApi, specifier: string, fromFile: string): string | null {
  return tryTsResolve(ts, specifier, fromFile)
    ?? resolveNodeSpecifier(specifier, fromFile)
    ?? resolveRelativeSpecifier(specifier, fromFile);
}

function visitKey(filePath: string, exportName: string | null): string {
  return `${filePath}\0${exportName ?? "*"}`;
}

function getSearchDirs(fromFile: string): string[] {
  const dirs: string[] = [];
  let dir = dirname(fromFile);
  while (dir !== dirname(dir)) {
    dirs.push(dir);
    dir = dirname(dir);
  }
  dirs.push(dir);
  return dirs;
}

// ── AST visitor helpers ────────────────────────────────────────────────────────

function collectImportBindings(
  api: TsApi, sf: TS.SourceFile | TS.ModuleBlock, bindings: Map<string, ImportBinding>,
): void {
  for (const stmt of sf.statements) {
    if (!api.isImportDeclaration(stmt) || !api.isStringLiteral(stmt.moduleSpecifier)) continue;
    const clause = stmt.importClause;
    if (!clause) continue;
    const specifier = stmt.moduleSpecifier.text;
    if (clause.name) {
      bindings.set(clause.name.text, { specifier, exportName: "default", namespace: false });
    }
    const named = clause.namedBindings;
    if (!named) continue;
    if (api.isNamespaceImport(named)) {
      bindings.set(named.name.text, { specifier, exportName: "*", namespace: true });
    } else {
      for (const el of named.elements) {
        bindings.set(el.name.text, {
          specifier,
          exportName: (el.propertyName ?? el.name).text,
          namespace: false,
        });
      }
    }
  }
}

function importBindingForName(
  name: string,
  imports: Map<string, ImportBinding>,
): { specifier: string; exportName: string } | null {
  const parts = name.split(".");
  const binding = imports.get(parts[0]);
  if (!binding) return null;
  if (binding.namespace) {
    const exportName = parts.slice(1).join(".");
    return exportName ? { specifier: binding.specifier, exportName } : null;
  }
  return { specifier: binding.specifier, exportName: [binding.exportName, ...parts.slice(1)].join(".") };
}

// Resolve one export at a time. A barrel can rename the same symbol at
// several boundaries, or re-export an imported binding without a "from".
function parseSourceForTypes(
  ts: TsApi,
  source: string,
  exportName: string | null,
  filePath: string | null,
  visited: Set<string>,
): TypeSignatureMap {
  const sf = ts.createSourceFile(filePath ?? "input.ts", source, ts.ScriptTarget.Latest, true);
  const result: TypeSignatureMap = new Map();
  const imports = new Map<string, ImportBinding>();
  collectImportBindings(ts, sf, imports);
  const classes = new Map<string, TS.ClassDeclaration>();
  const functions = new Map<string, TS.FunctionDeclaration>();
  const interfaces = new Map<string, TS.InterfaceDeclaration[]>();
  const constructors = new Map<string, string>();
  const stars: string[] = [];
  let localName = exportName;

  function follow(specifier: string, name: string | null): void {
    if (!filePath) return;
    const path = resolveModulePath(ts, specifier, filePath);
    if (!path) return;
    const key = visitKey(path, name);
    if (visited.has(key)) return;
    visited.add(key);
    let contents: string;
    try {
      contents = readFileSync(path, "utf-8");
    } catch {
      return;
    }
    const signatures = parseSourceForTypes(ts, contents, name, path, visited);
    for (const [member, signature] of signatures) {
      if (!result.has(member)) result.set(member, signature);
    }
    mergeDeclaredMembers(result, signatures);
  }

  for (const stmt of sf.statements) {
    if (ts.isExportAssignment(stmt) && ts.isIdentifier(stmt.expression) &&
        (exportName === "default" || exportName?.startsWith("default."))) {
      localName = stmt.expression.text + exportName.slice("default".length);
    }
    if (!ts.isExportDeclaration(stmt)) continue;
    const from = stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)
      ? stmt.moduleSpecifier.text : null;
    if (!exportName || !stmt.exportClause) {
      if (from && exportName !== "default") stars.push(from);
      continue;
    }
    if (!ts.isNamedExports(stmt.exportClause)) continue;
    const match = stmt.exportClause.elements.find(el => el.name.text === exportName);
    if (!match) continue;
    localName = (match.propertyName ?? match.name).text;
    if (from) {
      follow(from, localName);
      return result;
    }
  }

  function visit(node: TS.Node, scope = ""): void {
    if (ts.isModuleDeclaration(node) && node.body && ts.isModuleBlock(node.body)) {
      // Ambient Node modules put their imports inside the declare module block.
      if (ts.isStringLiteral(node.name)) collectImportBindings(ts, node.body, imports);
      const prefix = ts.isIdentifier(node.name) && node.name.text !== "global"
        ? scope + node.name.text + "." : scope;
      ts.forEachChild(node.body, child => visit(child, prefix));
      return;
    }
    if (ts.isClassDeclaration(node)) {
      if (node.name) classes.set(node.name.text, node);
      if (node.modifiers?.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) classes.set("default", node);
    } else if (ts.isInterfaceDeclaration(node)) {
      const name = scope + node.name.text;
      const declarations = interfaces.get(name) ?? [];
      declarations.push(node);
      interfaces.set(name, declarations);
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.type) {
      const name = node.name.text;
      if (ts.isImportTypeNode(node.type) && node.type.qualifier &&
          ts.isLiteralTypeNode(node.type.argument) && ts.isStringLiteral(node.type.argument.literal)) {
        imports.set(name, {
          specifier: node.type.argument.literal.text,
          exportName: node.type.qualifier.getText(),
          namespace: false,
        });
      } else if (ts.isTypeLiteralNode(node.type)) {
        // Generated bases may be declared as { new(...): import("./base").Instance }.
        const instance = node.type.members.find(ts.isConstructSignatureDeclaration)?.type;
        if (instance && ts.isImportTypeNode(instance) && instance.qualifier &&
            ts.isLiteralTypeNode(instance.argument) && ts.isStringLiteral(instance.argument.literal)) {
          imports.set(name, {
            specifier: instance.argument.literal.text,
            exportName: instance.qualifier.getText(),
            namespace: false,
          });
        } else if (instance && ts.isTypeReferenceNode(instance)) {
          constructors.set(name, instance.typeName.getText());
        }
      } else if (ts.isTypeQueryNode(node.type)) {
        constructors.set(name, node.type.exprName.getText());
      }
    } else if (ts.isFunctionDeclaration(node) && node.name) {
      const name = node.name.text;
      if (!functions.has(scope + name)) functions.set(scope + name, node);
      if ((!localName || name === localName) && !result.has(name)) {
        result.set(name, {
          params: extractParams(node.parameters),
          returnType: node.type?.getText().replace(/\s+/g, " ").trim() ?? null,
        });
      }
    }
    ts.forEachChild(node, child => visit(child, scope));
  }
  ts.forEachChild(sf, visit);

  if (!localName) {
    for (const decl of classes.values()) visitClass(ts, decl, result, functions);
  } else {
    const seen = new Set<string>();
    function collect(name: string): void {
      if (seen.has(name)) return;
      seen.add(name);
      const alias = constructors.get(name);
      if (alias && alias !== name && !classes.has(name)) {
        collect(alias);
        return;
      }
      const cls = classes.get(name);
      const declarations: InstanceDeclaration[] = [...(interfaces.get(name) ?? [])];
      if (cls) declarations.unshift(cls);
      if (!declarations.length) {
        const binding = importBindingForName(name, imports);
        if (binding) follow(binding.specifier, binding.exportName);
        return;
      }
      // Visit all merged declarations before bases so overrides win.
      for (const decl of declarations) visitClass(ts, decl, result, functions);
      for (const decl of declarations) {
        const bases = decl.heritageClauses?.find(h => h.token === ts.SyntaxKind.ExtendsKeyword);
        for (const base of bases?.types ?? []) collect(base.expression.getText());
      }
    }
    collect(localName);
    // A declaration may expose only a constructor, with its entire
    // method contract supplied by an implemented interface.
    if (!result.size) {
      const contracts = classes.get(localName)?.heritageClauses?.find(h => h.token === ts.SyntaxKind.ImplementsKeyword);
      for (const contract of contracts?.types ?? []) collect(contract.expression.getText());
    }
    // @types/node splits Buffer across two declaration files referenced
    // from its index. Parsing only buffer.d.ts loses slice and subarray.
    if (localName === "Buffer" && filePath?.endsWith(join("@types", "node", "buffer.d.ts"))) {
      follow("./buffer.buffer", "Buffer");
    }
  }
  if (!localName || !result.size) {
    for (const specifier of stars) follow(specifier, exportName);
  }
  return result;
}

// ── package resolution ──────────────────────────────────────────────────────────

export function resolvePackageTypesPath(packageName: string, fromDir: string = process.cwd()): string | null {
  const directTypesPath = resolveDirectPackageTypes(packageName, fromDir);
  if (directTypesPath) return directTypesPath;

  const ts = getTs();
  if (!ts) return null;
  const virtualFrom = resolve(fromDir, "__resolve__.ts");
  return tryTsResolve(ts, packageName, virtualFrom);
}

// ── export listing ─────────────────────────────────────────────────────────────

export interface ExportDescriptor {
  name: string;
  kind: "class" | "function" | "constant" | "default";
}

function hasExportModifier(api: TsApi, node: unknown): boolean {
  const modifiers = (node as { modifiers?: unknown[] }).modifiers;
  if (!modifiers) return false;
  return modifiers.some(
    (m) => (m as { kind: number }).kind === api.SyntaxKind.ExportKeyword,
  );
}

interface ExportNodeShape {
  name?: { getText(): string };
  declarationList?: { declarations: Array<{ name: { getText(): string } }> };
  expression?: { getText(): string };
  exportClause?: { elements?: Array<{ name: { getText(): string } }> };
}

function variableExports(n: ExportNodeShape): ExportDescriptor[] {
  return (n.declarationList?.declarations ?? []).map(
    (d): ExportDescriptor => ({ name: d.name.getText(), kind: "constant" }),
  );
}

function defaultExport(expression?: { getText(): string }): ExportDescriptor[] {
  if (!expression) return [];
  const name = expression.getText();
  return /^[A-Za-z_$]/.test(name) ? [{ name, kind: "default" }] : [];
}

function reExportNames(clause?: { elements?: Array<{ name: { getText(): string } }> }): ExportDescriptor[] {
  return (clause?.elements ?? []).map(
    (e): ExportDescriptor => ({ name: e.name.getText(), kind: "constant" }),
  );
}

function isExported(api: TsApi, node: unknown): boolean {
  // `export { … }` / `export … from` (ExportDeclaration) and `export default …`
  // (ExportAssignment) are exports by syntax and carry no `export` modifier.
  return (
    hasExportModifier(api, node) ||
    api.isExportDeclaration(node as Parameters<typeof api.isExportDeclaration>[0]) ||
    api.isExportAssignment(node as Parameters<typeof api.isExportAssignment>[0])
  );
}

function exportDescriptors(api: TsApi, node: unknown, n: ExportNodeShape): ExportDescriptor[] {
  if (api.isClassDeclaration(node as Parameters<typeof api.isClassDeclaration>[0]) && n.name) {
    return [{ name: n.name.getText(), kind: "class" }];
  }
  if (api.isFunctionDeclaration(node as Parameters<typeof api.isFunctionDeclaration>[0]) && n.name) {
    return [{ name: n.name.getText(), kind: "function" }];
  }
  if (api.isVariableStatement(node as Parameters<typeof api.isVariableStatement>[0])) {
    return variableExports(n);
  }
  if (api.isExportAssignment(node as Parameters<typeof api.isExportAssignment>[0])) {
    return defaultExport(n.expression);
  }
  if (api.isExportDeclaration(node as Parameters<typeof api.isExportDeclaration>[0])) {
    return reExportNames(n.exportClause);
  }
  return [];
}

function collectExportedDeclarations(api: TsApi, sf: unknown): ExportDescriptor[] {
  const seen = new Set<string>();
  const exports: ExportDescriptor[] = [];

  function visitStatement(node: unknown): void {
    if (!isExported(api, node)) return;
    const n = node as ExportNodeShape;
    for (const d of exportDescriptors(api, node, n)) {
      if (!seen.has(d.name)) {
        seen.add(d.name);
        exports.push(d);
      }
    }
  }

  api.forEachChild(sf as Parameters<typeof api.forEachChild>[0], visitStatement);
  return exports;
}

export function listPackageExports(source: string, filePath: string): ExportDescriptor[] {
  const ts = getTs();
  if (!ts) return [];
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
  return collectExportedDeclarations(ts, sf);
}

// ── type signature parsing ─────────────────────────────────────────────────────

export function parseTypeSignatures(
  source: string,
  exportName: string | null,
  filePath?: string,
): TypeSignatureMap | null {
  const ts = getTs();
  if (!ts) return null;

  const visited = new Set<string>();
  if (filePath) visited.add(visitKey(filePath, exportName));

  const result = parseSourceForTypes(ts, source, exportName, filePath ?? null, visited);
  return result.size > 0 ? result : null;
}
