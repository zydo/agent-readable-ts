// SPDX-FileCopyrightText: 2026 zydo and other agent-readable-ts contributors
// SPDX-License-Identifier: LicenseRef-MITNC-1.0
/**
 * Specifier parsing, type-declaration loading, and on-demand package
 * acquisition for the CLI.
 *
 * Everything here is side-effect-light and free of `process.exit`: functions
 * that hit an unrecoverable condition throw, so the CLI entry point can convert
 * the error to a message and the logic stays unit-testable.
 */

import { parseTypeSignatures } from "./source-types.js";
import { formatTypedSig } from "./model.js";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join, resolve } from "node:path";
import { readFileSync, writeFileSync, mkdirSync, existsSync, rmSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { randomUUID } from "node:crypto";
import type { TypeSignatureMap } from "./model.js";
import type { ExportDescriptor } from "./source-types.js";

export const CACHE_DIR =
  process.env.AGENT_READABLE_CACHE ?? join(homedir(), ".cache", "agent-readable-ts");

// ── specifier parsing ──────────────────────────────────────────────────────────

export function parseSpecifier(specifier: string): { modulePath: string; exportName: string | null } {
  // Node builtins keep their prefix ("node:fs"); a second colon names an export
  // ("node:fs:ReadStream") so the prefix is never mistaken for a package name.
  if (specifier.startsWith("node:")) {
    const rest = specifier.slice("node:".length);
    const builtinColon = rest.indexOf(":");
    if (builtinColon === -1) return { modulePath: specifier, exportName: null };
    return { modulePath: `node:${rest.slice(0, builtinColon)}`, exportName: rest.slice(builtinColon + 1) };
  }
  const colonIdx = specifier.lastIndexOf(":");
  // Ignore a Windows drive-letter colon (e.g. "C:\path") so paths without an
  // explicit export are not split at the drive letter.
  if (colonIdx <= 1) {
    return { modulePath: specifier, exportName: null };
  }
  return { modulePath: specifier.slice(0, colonIdx), exportName: specifier.slice(colonIdx + 1) };
}

// ── CLI argument parsing ───────────────────────────────────────────────────────

/** Thrown for CLI argument errors; the CLI prints the message plus usage. */
export class CliUsageError extends Error {}

export interface CliArgs {
  allowInstall: boolean;
  specifier: string;
}

export function parseCliArgs(argv: string[]): CliArgs {
  const allowInstall = argv.includes("--install");
  const positional = argv.filter((arg) => arg !== "--install");
  const unknownFlag = positional.find((arg) => arg.startsWith("--"));
  if (unknownFlag) throw new CliUsageError(`Unknown option "${unknownFlag}"`);
  const specifier = positional[0];
  if (!specifier) throw new CliUsageError("Missing <module-path> or <package-name> argument.");
  return { allowInstall, specifier };
}

export function isBarePackageName(modulePath: string): boolean {
  if (modulePath.startsWith(".")) return false;
  if (modulePath.startsWith("/")) return false;
  if (modulePath.startsWith("node:")) return false;
  if (/\.[a-zA-Z]{1,4}$/.test(modulePath)) return false;
  return true;
}

export function splitPackageSpec(spec: string): { name: string; install: string } {
  // Separate an install spec (which may carry a version) from the import name.
  // Scoped: "@scope/pkg@1.2.3" → name "@scope/pkg". Plain: "pkg@1" → name "pkg".
  const at = spec.startsWith("@") ? spec.indexOf("@", 1) : spec.indexOf("@");
  return at > 0 ? { name: spec.slice(0, at), install: spec } : { name: spec, install: spec };
}

// ── export walking ─────────────────────────────────────────────────────────────

export function walkExportPath(target: unknown, exportPath: string): unknown {
  let current: unknown = target;
  for (const part of exportPath.split(".")) {
    if (current === null || current === undefined) {
      throw new Error(`Cannot resolve "${part}" on null/undefined while walking "${exportPath}".`);
    }
    const obj = current as Record<string, unknown>;
    if (!(part in obj)) {
      const available = Object.keys(obj).join(", ");
      throw new Error(`Export "${part}" not found. Available exports: ${available || "(none)"}`);
    }
    current = obj[part];
  }
  return current;
}

// ── type signature loading ─────────────────────────────────────────────────────

function parseFile(path: string, exportName: string | null): TypeSignatureMap | undefined {
  try {
    const source = readFileSync(path, "utf-8");
    return parseTypeSignatures(source, exportName, path) ?? undefined;
  } catch {
    return undefined;
  }
}

function adjacentDtsPath(absolutePath: string): string | null {
  if (absolutePath.endsWith(".js")) return absolutePath.replace(/\.js$/, ".d.ts");
  if (absolutePath.endsWith(".mjs")) return absolutePath.replace(/\.mjs$/, ".d.mts");
  if (absolutePath.endsWith(".cjs")) return absolutePath.replace(/\.cjs$/, ".d.cts");
  return null;
}

export function loadTypeSigs(absolutePath: string, exportName: string | null): TypeSignatureMap | undefined {
  // Declaration files: parse directly.
  if (absolutePath.endsWith(".d.ts") || absolutePath.endsWith(".d.mts") || absolutePath.endsWith(".d.cts")) {
    return parseFile(absolutePath, exportName);
  }

  // Source files (.ts excluding .d.ts, or .tsx): parse directly.
  if (absolutePath.endsWith(".tsx") || (absolutePath.endsWith(".ts") && !absolutePath.endsWith(".d.ts"))) {
    return parseFile(absolutePath, exportName);
  }

  // .js/.mjs/.cjs: look for an adjacent declaration file.
  const dtsPath = adjacentDtsPath(absolutePath);
  return dtsPath ? parseFile(dtsPath, exportName) : undefined;
}

// ── export list formatting ─────────────────────────────────────────────────────

export function formatExportList(packageName: string, exports: ExportDescriptor[], typeSigs?: TypeSignatureMap): string {
  const lines = exports.map((e) => {
    if (e.kind === "class") return `- \`${e.name}\` class`;
    if (e.kind === "function") {
      const sig = typeSigs?.get(e.name);
      if (sig) {
        return `- \`${e.name}${formatTypedSig(sig)}\` function`;
      }
      return `- \`${e.name}(...)\` function`;
    }
    if (e.kind === "default") return `- \`${e.name}\` (default export)`;
    return `- \`${e.name}\` object`;
  });

  return `# ${packageName}\n\n## Exports\n\n${lines.join("\n")}\n`;
}

function isClassValue(value: unknown): boolean {
  return typeof value === "function" && /^class\s/.test(Function.prototype.toString.call(value));
}

function runtimeExportKind(name: string, value: unknown): ExportDescriptor["kind"] {
  if (name === "default") return "default";
  if (isClassValue(value)) return "class";
  if (typeof value === "function") return "function";
  return "constant";
}

export function listRuntimeExports(mod: Record<string, unknown>): ExportDescriptor[] {
  return Object.keys(mod)
    .filter((name) => name !== "__esModule")
    .map((name): ExportDescriptor => ({ name, kind: runtimeExportKind(name, mod[name]) }));
}

// ── on-demand package acquisition ───────────────────────────────────────────────

export function isModuleNotFound(err: unknown): boolean {
  const code = (err as { code?: string }).code;
  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
}

export function notInstalledError(name: string, install: string, cwd: string = process.cwd()): Error {
  let message =
    `Package "${name}" is not installed. ` +
    `Run "npm install ${install}" in your project, or re-run with --install to fetch it on demand.`;
  // A bare-looking specifier that names an existing local path was probably
  // meant as a file path; the leading "./" is what makes it one.
  if (name.includes("/") && existsSync(resolve(cwd, name))) {
    message += ` "${name}" also exists as a local path; did you mean "./${name}"?`;
  }
  return new Error(message);
}

export function isInstalledIn(name: string, dir: string): boolean {
  const req = createRequire(join(dir, "__resolve__.js"));
  try {
    req.resolve(name);
    return true;
  } catch {
    // ESM-only packages can refuse `require.resolve`; fall back to package.json.
  }
  try {
    req.resolve(`${name}/package.json`);
    return true;
  } catch {
    return false;
  }
}

// The cache directory is shared across processes (agents fan out CLI calls), so
// concurrent installs must be serialized. mkdir is atomic: it succeeds for
// exactly one process, which makes it a lock without a lockfile library.

const LOCK_STALE_MS = 10 * 60_000;
const LOCK_TIMEOUT_MS = 5 * 60_000;
const LOCK_POLL_MS = 100;

function tryAcquireLockDir(lockDir: string): boolean {
  try {
    mkdirSync(lockDir);
    return true;
  } catch {
    return false;
  }
}

function isStaleLockDir(lockDir: string): boolean {
  const stats = statSync(lockDir, { throwIfNoEntry: false });
  return stats !== undefined && Date.now() - stats.mtimeMs > LOCK_STALE_MS;
}

function sleepMs(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function acquireInstallLock(dir: string, timeoutMs: number = LOCK_TIMEOUT_MS): string {
  const lockDir = join(dir, ".install-lock");
  const deadline = Date.now() + timeoutMs;
  while (!tryAcquireLockDir(lockDir)) {
    if (isStaleLockDir(lockDir)) {
      rmSync(lockDir, { recursive: true, force: true });
      continue;
    }
    if (Date.now() >= deadline) {
      throw new Error(`Timed out waiting for a concurrent agent-readable-ts install in ${dir}.`);
    }
    sleepMs(LOCK_POLL_MS);
  }
  return lockDir;
}

export function releaseInstallLock(lockDir: string): void {
  rmSync(lockDir, { recursive: true, force: true });
}

function runCacheInstall(install: string, dir: string): void {
  process.stderr.write(`Installing ${install} on demand into ${dir} ...\n`);
  try {
    // Save into the cache's own package.json so previously fetched packages are
    // not pruned as "extraneous" when a different package is installed later.
    // --ignore-scripts prevents arbitrary lifecycle scripts from running.
    execFileSync(
      "npm",
      [
        "install",
        install,
        "--prefix",
        dir,
        "--save",
        "--ignore-scripts",
        "--no-audit",
        "--no-fund",
        "--loglevel=error",
      ],
      { stdio: ["ignore", "ignore", "inherit"] },
    );
  } catch (err) {
    throw new Error(`Failed to install "${install}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

export function ensureCacheInstall(
  name: string,
  install: string,
  dir: string = CACHE_DIR,
  allowInstall = false,
): string {
  mkdirSync(dir, { recursive: true });
  const pkgJson = join(dir, "package.json");
  if (!existsSync(pkgJson)) {
    writeFileSync(pkgJson, JSON.stringify({ name: "agent-readable-cache", private: true }) + "\n");
  }
  if (isInstalledIn(name, dir)) return dir;
  if (!allowInstall) throw notInstalledError(name, install);

  const lockDir = acquireInstallLock(dir);
  try {
    // Re-check under the lock: the holder may have installed the package.
    if (!isInstalledIn(name, dir)) {
      runCacheInstall(install, dir);
    }
  } finally {
    releaseInstallLock(lockDir);
  }
  return dir;
}

function resolveEntry(name: string, dir: string): string | null {
  try {
    return createRequire(join(dir, "__resolve__.js")).resolve(name);
  } catch {
    return null;
  }
}

function packageJsonFromEntry(entryPath: string): string | null {
  let dir = dirname(entryPath);
  while (dir !== dirname(dir)) {
    const pkgJsonPath = join(dir, "package.json");
    if (existsSync(pkgJsonPath)) return pkgJsonPath;
    dir = dirname(dir);
  }
  return null;
}

function packageRootFromEntry(entryPath: string): string | null {
  const pkgJsonPath = packageJsonFromEntry(entryPath);
  return pkgJsonPath ? dirname(pkgJsonPath) : null;
}

export function resolvePackageRootFromDir(name: string, dir: string): string | null {
  const req = createRequire(join(dir, "__resolve__.js"));
  try {
    return dirname(req.resolve(`${name}/package.json`));
  } catch {
    // package.json may be hidden by the package exports map.
  }

  try {
    const pkgJsonPath = packageJsonFromEntry(req.resolve(name));
    return pkgJsonPath ? dirname(pkgJsonPath) : null;
  } catch {
    return null;
  }
}

export function resolveLocalPackageRoot(name: string): string | null {
  const req = createRequire(import.meta.url);
  try {
    return dirname(req.resolve(`${name}/package.json`));
  } catch {
    // package.json may be hidden by the package exports map.
  }

  try {
    const resolvedUrl = import.meta.resolve(name);
    if (resolvedUrl.startsWith("file:")) {
      const pkgJsonPath = packageJsonFromEntry(fileURLToPath(resolvedUrl));
      if (pkgJsonPath) return dirname(pkgJsonPath);
    }
  } catch {
    // Fall back to the CommonJS resolver below.
  }

  try {
    const pkgJsonPath = packageJsonFromEntry(req.resolve(name));
    return pkgJsonPath ? dirname(pkgJsonPath) : null;
  } catch {
    return null;
  }
}

export async function importFromDir(name: string, dir: string): Promise<Record<string, unknown>> {
  // A loader placed in `dir` resolves the bare specifier against dir/node_modules;
  // dynamic import transparently handles both CJS and ESM packages.
  const loaderPath = join(dir, `.arload-${randomUUID()}.mjs`);
  writeFileSync(loaderPath, `export default await import(${JSON.stringify(name)});\n`);
  try {
    const loaded = (await import(pathToFileURL(loaderPath).href)) as { default: Record<string, unknown> };
    return loaded.default;
  } catch (err) {
    // Some package layouts (CJS, no "exports" map) trip ESM bare-specifier
    // resolution, which falls back to a non-existent index.js. Resolve the real
    // entry via Node's CJS resolver and import that file directly instead.
    const entry = resolveEntry(name, dir);
    if (!entry) throw err;
    return (await import(pathToFileURL(entry).href)) as Record<string, unknown>;
  } finally {
    rmSync(loaderPath, { force: true });
  }
}

interface LoadedFromDir {
  mod: Record<string, unknown>;
  root: string | null;
}

function resolveEsmFromDir(name: string, dir: string): string | null {
  // Resolve as if importing from `dir` without writing any loader file there.
  // Some Node 20 releases ignore the second `parent` argument of
  // import.meta.resolve and silently resolve against this module instead,
  // returning a bogus sibling path without throwing. Treat any answer that is
  // not an existing file under `dir` as "not resolvable here" so loadFromDir
  // falls back to the CJS resolver.
  try {
    const parent = pathToFileURL(join(dir, "__resolve__.mjs")).href;
    const resolved = import.meta.resolve(name, parent);
    const base = pathToFileURL(dir).href.replace(/\/?$/, "/");
    if (!resolved.startsWith("file:") || !resolved.startsWith(base)) return null;
    return existsSync(fileURLToPath(resolved)) ? resolved : null;
  } catch {
    return null;
  }
}

async function importEntryUrl(url: string, name: string): Promise<Record<string, unknown>> {
  try {
    return (await import(url)) as Record<string, unknown>;
  } catch (err) {
    // The package resolved, so a failure here is the package's own problem —
    // do not fall through to the "not installed" path.
    throw new Error(`Cannot import package "${name}": ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function loadFromDir(name: string, dir: string): Promise<LoadedFromDir | null> {
  const resolvedUrl = resolveEsmFromDir(name, dir);
  if (resolvedUrl) {
    const entryPath = fileURLToPath(resolvedUrl);
    return { mod: await importEntryUrl(resolvedUrl, name), root: packageRootFromEntry(entryPath) };
  }
  // ESM resolution refused (e.g. the exports map only offers a "require"
  // condition); the CJS resolver and a direct file import cover those layouts.
  const entry = resolveEntry(name, dir);
  if (entry) {
    return { mod: await importEntryUrl(pathToFileURL(entry).href, name), root: packageRootFromEntry(entry) };
  }
  return null;
}

export interface LoadedPackage {
  mod: Record<string, unknown>;
  typesDir: string;
}

export async function loadPackage(
  spec: string,
  cacheDir: string = CACHE_DIR,
  allowInstall = false,
): Promise<LoadedPackage> {
  const { name, install } = splitPackageSpec(spec);

  // Prefer a copy already resolvable from the current project: under npx the
  // CLI's own location says nothing about what the user has installed, so cwd
  // must be consulted first, not just the CLI's node_modules.
  const fromCwd = await loadFromDir(name, process.cwd());
  if (fromCwd) return { mod: fromCwd.mod, typesDir: fromCwd.root ?? process.cwd() };

  try {
    const mod = (await import(name)) as Record<string, unknown>;
    return { mod, typesDir: resolveLocalPackageRoot(name) ?? process.cwd() };
  } catch (err) {
    if (!isModuleNotFound(err)) {
      throw new Error(`Cannot import package "${name}": ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Not installed locally: fetch on demand into the cache, then load from there.
  const dir = ensureCacheInstall(name, install, cacheDir, allowInstall);
  const mod = await importFromDir(name, dir);
  return { mod, typesDir: resolvePackageRootFromDir(name, dir) ?? dir };
}
