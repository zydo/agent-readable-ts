#!/usr/bin/env node
// SPDX-FileCopyrightText: 2026 zydo and other agent-readable-ts contributors
// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { agentHelp } from "./index.js";
import { resolvePackageTypesPath, listPackageExports, resolveBuiltinTypesPath } from "./source-types.js";
import {
  CliUsageError,
  parseCliArgs,
  parseSpecifier,
  isBarePackageName,
  splitPackageSpec,
  walkExportPath,
  loadTypeSigs,
  formatExportList,
  listRuntimeExports,
  loadPackage,
} from "./packages.js";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { readFileSync } from "node:fs";

function usage(): never {
  process.stderr.write(
    "Usage: agent-readable-ts [--install] <module-path>[:<export-name>]\n" +
    "       agent-readable-ts [--install] <package-name>[:<export-name>]\n" +
    "       agent-readable-ts node:<builtin>[:<export-name>]\n" +
    "\n" +
    "Options:\n" +
    "  --install  Allow fetching a package on demand (with npm install) when it\n" +
    "             is not already installed locally or in the cache.\n",
  );
  process.exit(1);
}

function fail(message: string): never {
  process.stderr.write(`Error: ${message}\n`);
  process.exit(1);
}

// ── helpers ────────────────────────────────────────────────────────────────────

/** Extract the leaf name from a dotted export path for type-signature lookup. */
function leafName(exportName: string | null): string | null {
  if (!exportName) return null;
  const lastDot = exportName.lastIndexOf(".");
  return lastDot >= 0 ? exportName.slice(lastDot + 1) : exportName;
}

// ── file-based handling ────────────────────────────────────────────────────────

async function handleFile(modulePath: string, exportName: string | null): Promise<void> {
  const absolutePath = resolve(process.cwd(), modulePath);
  const fileUrl = pathToFileURL(absolutePath).href;

  let mod: Record<string, unknown>;
  try {
    mod = (await import(fileUrl)) as Record<string, unknown>;
  } catch (err) {
    fail(`Cannot import "${modulePath}": ${err instanceof Error ? err.message : String(err)}`);
  }

  const target = exportName ? walkExportPath(mod, exportName) : mod;
  const typeSigs = loadTypeSigs(absolutePath, leafName(exportName));
  process.stdout.write(agentHelp(target, typeSigs));
}

// ── node: builtin handling ─────────────────────────────────────────────────────

async function handleBuiltin(modulePath: string, exportName: string | null): Promise<void> {
  let mod: Record<string, unknown>;
  try {
    mod = (await import(modulePath)) as Record<string, unknown>;
  } catch (err) {
    fail(`Cannot import "${modulePath}": ${err instanceof Error ? err.message : String(err)}`);
  }

  // No export name: list all exports
  if (!exportName) {
    process.stdout.write(formatExportList(modulePath, listRuntimeExports(mod)));
    return;
  }

  const target = walkExportPath(mod, exportName);
  const dtsPath = resolveBuiltinTypesPath(modulePath);
  const typeSigs = dtsPath ? loadTypeSigs(dtsPath, leafName(exportName)) : undefined;
  process.stdout.write(agentHelp(target, typeSigs));
}

// ── package-based handling ─────────────────────────────────────────────────────

async function handlePackage(spec: string, exportName: string | null, allowInstall: boolean): Promise<void> {
  const { name } = splitPackageSpec(spec);
  const { mod, typesDir } = await loadPackage(spec, undefined, allowInstall);

  const dtsPath = resolvePackageTypesPath(name, typesDir);

  // No export name: list all exports
  if (!exportName) {
    const dtsExports = dtsPath ? listPackageExports(readFileSync(dtsPath, "utf-8"), dtsPath) : [];
    const exports = dtsExports.length > 0 ? dtsExports : listRuntimeExports(mod);
    if (exports.length === 0) fail(`No exports found in "${name}".`);
    const typeSigs = dtsPath ? loadTypeSigs(dtsPath, null) : undefined;
    process.stdout.write(formatExportList(name, exports, typeSigs));
    return;
  }

  // When Node loads a CommonJS entry for a one-off CLI, the module
  // namespace may expose only default even for named properties of exports.
  const first = exportName.split(".")[0];
  const useDefault = !(first in mod) && mod.default != null &&
    Object.hasOwn(mod.default, first);
  const target = walkExportPath(useDefault ? mod.default : mod, exportName);
  const typeSigs = dtsPath ? loadTypeSigs(dtsPath, leafName(exportName)) : undefined;
  process.stdout.write(agentHelp(target, typeSigs));
}

// ── main ───────────────────────────────────────────────────────────────────────

try {
  const { allowInstall, specifier } = parseCliArgs(process.argv.slice(2));
  const { modulePath, exportName } = parseSpecifier(specifier);
  if (modulePath.startsWith("node:")) {
    await handleBuiltin(modulePath, exportName);
  } else if (isBarePackageName(modulePath)) {
    await handlePackage(modulePath, exportName, allowInstall);
  } else {
    await handleFile(modulePath, exportName);
  }
} catch (err) {
  if (err instanceof CliUsageError) {
    process.stderr.write(`Error: ${err.message}\n`);
    usage();
  }
  fail(err instanceof Error ? err.message : String(err));
}
