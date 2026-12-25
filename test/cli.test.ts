// SPDX-FileCopyrightText: 2026 zydo and other agent-readable-ts contributors
// SPDX-License-Identifier: LicenseRef-MITNC-1.0
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import type { ExecFileException } from "node:child_process";
import { chmodSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

const CLI_PATH = join(import.meta.dirname, "..", "src", "cli.js");
const FIXTURES_DIR = join(import.meta.dirname, "..", ".cli-fixtures");

function exitCode(err: ExecFileException | null): number {
  if (!err) return 0;
  if (typeof err.code === "number") return err.code;
  return 1;
}

function runCli(
  args: string[],
  env?: Record<string, string>,
  cwd?: string,
): Promise<{ stdout: string; stderr: string; code: number | null }> {
  return new Promise((resolve) => {
    const options = { timeout: 30000, cwd, env: { ...process.env, ...env } };
    const child = execFile("node", [CLI_PATH, ...args], options, (err, stdout, stderr) => {
      resolve({
        stdout: stdout ?? "",
        stderr: stderr ?? "",
        code: exitCode(err),
      });
    });
    child.on("error", (err) => {
      resolve({ stdout: "", stderr: err.message, code: 1 });
    });
  });
}

describe("CLI", () => {
  beforeEach(() => {
    mkdirSync(FIXTURES_DIR, { recursive: true });
  });

  afterEach(() => {
    rmSync(FIXTURES_DIR, { recursive: true, force: true });
  });

  it("prints usage to stderr with no args", async () => {
    const result = await runCli([]);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes("Usage"));
    assert.ok(result.stderr.includes("--install"));
    assert.equal(result.stdout, "");
  });

  it("rejects unknown options with usage", async () => {
    const result = await runCli(["--bogus", "commander"]);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes('Unknown option "--bogus"'));
    assert.ok(result.stderr.includes("Usage"));
  });

  it("refuses to fetch a missing package without --install", async () => {
    const cacheDir = join(FIXTURES_DIR, "cache");
    const result = await runCli(["not-a-real-pkg-zzz-987"], { AGENT_READABLE_CACHE: cacheDir });
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes("not installed"));
    assert.ok(result.stderr.includes("--install"));
  });

  it("prints help for a class instance from .mjs fixture", async () => {
    const fixturePath = join(FIXTURES_DIR, "sensor.mjs");
    writeFileSync(fixturePath, String.raw`
export class Sensor {
  calibrate(offset) { /* stub */ }
  read() { return 0; }
  agentNotes() {
    return "## Do\n\n- Call calibrate() before read().";
  }
}
`);
    const result = await runCli([`${fixturePath}:Sensor`]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# Sensor"));
    assert.ok(result.stdout.includes("calibrate(offset)"));
    assert.ok(result.stdout.includes("read()"));
    assert.ok(result.stdout.includes("## Notes from Sensor"));
  });

  it("prints help for a function from .mjs fixture", async () => {
    const fixturePath = join(FIXTURES_DIR, "fn.mjs");
    writeFileSync(fixturePath, `
export function connect(host, port) { /* stub */ }
`);
    const result = await runCli([`${fixturePath}:connect`]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# connect"));
    assert.ok(result.stdout.includes("connect(host, port)"));
    assert.ok(result.stdout.includes("## Signature"));
  });

  it("prints help for a module namespace (no colon)", async () => {
    const fixturePath = join(FIXTURES_DIR, "mod.mjs");
    writeFileSync(fixturePath, `
export function go() { /* stub */ }
export class Widget { run() { /* stub */ } }
`);
    const result = await runCli([fixturePath]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# Object"));
  });

  it("prints error for invalid module path", async () => {
    const result = await runCli(["/nonexistent/path/blah.mjs:Foo"]);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes("Cannot import"));
  });

  it("prints error for missing export name", async () => {
    const fixturePath = join(FIXTURES_DIR, "missing.mjs");
    writeFileSync(fixturePath, `
export class Real { /* stub */ }
`);
    const result = await runCli([`${fixturePath}:DoesNotExist`]);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes('not found'));
    assert.ok(result.stderr.includes("Real"));
  });

  it("resolves nested export path with dots", async () => {
    const fixturePath = join(FIXTURES_DIR, "nested.mjs");
    writeFileSync(fixturePath, `
export const Things = {
  Helper: class Helper {
    doWork() { /* stub */ }
  }
};
`);
    const result = await runCli([`${fixturePath}:Things.Helper`]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# Helper"));
    assert.ok(result.stdout.includes("doWork()"));
  });

  it("extracts types from adjacent .d.mts for .mjs file", async () => {
    const jsPath = join(FIXTURES_DIR, "typed.mjs");
    const dtsPath = join(FIXTURES_DIR, "typed.d.mts");
    writeFileSync(jsPath, `
export class Store {
  get(key) { return undefined; }
  set(key, value) {}
}
`);
    writeFileSync(dtsPath, `
export declare class Store {
  get(key: string): unknown;
  set(key: string, value: number): void;
}
`);
    const result = await runCli([`${jsPath}:Store`]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("get(key: string): unknown"));
    assert.ok(result.stdout.includes("set(key: string, value: number): void"));
  });

  it("extracts types from adjacent .d.ts for .js file", async () => {
    const jsPath = join(FIXTURES_DIR, "api.js");
    const dtsPath = join(FIXTURES_DIR, "api.d.ts");
    writeFileSync(jsPath, `
export function fetch(url) { /* stub */ }
`);
    writeFileSync(dtsPath, `
export declare function fetch(url: string, options?: RequestInit): Promise<Response>;
`);
    const result = await runCli([`${jsPath}:fetch`]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("fetch(url: string, options: RequestInit): Promise<Response>"));
  });

  // ── package-name resolution ─────────────────────────────────────────────────

  it("lists exports from a package name", async () => {
    const result = await runCli(["commander"]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# commander"));
    assert.ok(result.stdout.includes("`Command` class"));
    assert.ok(result.stdout.includes("`Option` class"));
    assert.ok(result.stdout.includes("`program` object"));
    assert.ok(result.stdout.includes("createCommand") && result.stdout.includes("function"));
  });

  it("documents a specific export from a package", async () => {
    const result = await runCli(["commander:Command"]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# Command"));
    assert.ok(result.stdout.includes("## Public API"));
    assert.ok(result.stdout.includes("option(flags: string"));
    assert.ok(result.stdout.includes("parse(argv: readonly string[]"));
  });

  it("documents a function export from a package", async () => {
    const result = await runCli(["commander:createCommand"]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# createCommand"));
    assert.ok(result.stdout.includes("## Signature"));
  });

  it("lists runtime exports when package declarations are unavailable", async () => {
    const cacheDir = join(FIXTURES_DIR, "cache");
    const packageDir = join(cacheDir, "node_modules", "runtimeonly");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "runtimeonly", version: "1.0.0", type: "module", main: "index.js" }),
    );
    writeFileSync(join(packageDir, "index.js"), `
export class RuntimeClient {}
export function toFile() {}
export const config = {};
export default RuntimeClient;
`);

    const result = await runCli(["runtimeonly"], {
      AGENT_READABLE_CACHE: cacheDir,
    });
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# runtimeonly"));
    assert.ok(result.stdout.includes("## Exports"));
    assert.ok(result.stdout.includes("`RuntimeClient` class"));
    assert.ok(result.stdout.includes("`toFile(...)` function"));
    assert.ok(result.stdout.includes("`config` object"));
  });

  it("finds named classes attached to a CommonJS default export", async () => {
    const pkg = join(FIXTURES_DIR, "node_modules", "cjs-client");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({
      name: "cjs-client", main: "index.cjs", types: "index.d.ts",
    }));
    writeFileSync(join(pkg, "index.cjs"), `
      class Client { send(x) {} }
      module.exports = Object.fromEntries([["Client", Client]]);
    `);
    writeFileSync(join(pkg, "index.d.ts"), "export class Client { send(data: string): void }");
    const result = await runCli(["cjs-client:Client"], {}, FIXTURES_DIR);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /send\(data: string\): void/);
  });

  it("keeps inherited builtin signatures and split Buffer declarations", async () => {
    const buffer = await runCli(["node:buffer:Buffer"]);
    assert.equal(buffer.code, 0, buffer.stderr);
    assert.match(buffer.stdout, /slice\(start: number, end: number\): Buffer/);
    assert.match(buffer.stdout, /equals\(otherBuffer: Uint8Array/);
    const stream = await runCli(["node:stream:Transform"]);
    assert.equal(stream.code, 0, stream.stderr);
    assert.match(stream.stdout, /## Public API/);
    assert.match(stream.stdout, /getMaxListeners\(\): number/);
  });

  it("uses callable properties and re-exported base types from a consumer project on the first run", async () => {
    const pkg = join(FIXTURES_DIR, "node_modules", "typed-client");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({
      name: "typed-client", type: "module", main: "./index.js", types: "./index.d.ts",
    }));
    writeFileSync(join(pkg, "index.js"), `
      class Body { text() {} send(x) {} }
      export class Client extends Body { clone() {} }
    `);
    writeFileSync(join(pkg, "index.d.ts"), `
      import { C as Imported } from "./client.js";
      export { Imported as Client };
    `);
    writeFileSync(join(pkg, "client.d.ts"), `
      import Parent from "./body.js";
      declare class ClientImpl extends Parent { clone(): ClientImpl; }
      export { ClientImpl as C };
    `);
    writeFileSync(join(pkg, "body.d.ts"), `
      declare class Body {
        readonly text: () => Promise<string>;
        send(data: Uint8Array): boolean;
      }
      export default Body;
    `);
    const first = await runCli(["typed-client:Client"], {}, FIXTURES_DIR);
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /text\(\): Promise<string>/);
    assert.match(first.stdout, /send\(data: Uint8Array\): boolean/);
    assert.match(first.stdout, /clone\(\): ClientImpl/);
    const repeat = await runCli(["typed-client:Client"], {}, FIXTURES_DIR);
    assert.equal(repeat.stdout, first.stdout);
  });

  it("extracts types from an on-demand cached package", async () => {
    const cacheDir = join(FIXTURES_DIR, "typed-cache");
    const packageDir = join(cacheDir, "node_modules", "typedcache");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({
        name: "typedcache",
        version: "1.0.0",
        type: "module",
        main: "index.js",
        types: "index.d.ts",
        exports: {
          ".": {
            types: "./index.d.ts",
            default: "./index.js",
          },
        },
      }),
    );
    writeFileSync(join(packageDir, "index.js"), `
export class Client {
  run(input) {}
}
`);
    writeFileSync(join(packageDir, "index.d.ts"), `
export declare class Client {
  run(input: string): Promise<void>;
}
`);

    const result = await runCli(["typedcache:Client"], {
      AGENT_READABLE_CACHE: cacheDir,
    });
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# Client"));
    assert.ok(result.stdout.includes("run(input: string): Promise<void>"));
  });

  it("prints error for unknown package (on-demand install fails)", async () => {
    const fakeBinDir = join(FIXTURES_DIR, "bin");
    mkdirSync(fakeBinDir, { recursive: true });
    const fakeNpm = join(fakeBinDir, "npm");
    writeFileSync(fakeNpm, "#!/bin/sh\necho 'simulated npm install failure' >&2\nexit 1\n");
    chmodSync(fakeNpm, 0o755);

    const result = await runCli(["--install", "nonexistent-pkg-xyz-12345"], {
      AGENT_READABLE_CACHE: join(FIXTURES_DIR, "cache"),
      PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
    });
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes("Failed to install"));
  });

  it("prints error for missing export from a package", async () => {
    const result = await runCli(["commander:DoesNotExist"]);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes("not found"));
  });

  // ── node: builtins ───────────────────────────────────────────────────────────

  it("lists builtin module exports", async () => {
    const result = await runCli(["node:util"]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# node:util"));
    assert.ok(result.stdout.includes("## Exports"));
    assert.ok(result.stdout.includes("`format(...)` function"));
    assert.ok(result.stdout.includes("`TextDecoder` class"));
  });

  it("documents a builtin export with @types/node signatures", async () => {
    const result = await runCli(["node:util:format"]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# format"));
    assert.ok(result.stdout.includes("## Signature"));
    assert.ok(result.stdout.includes("format(format"));
    assert.ok(result.stdout.includes("): string"));
  });

  it("documents a builtin class with inherited @types/node methods", async () => {
    const result = await runCli(["node:fs:ReadStream"]);
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# ReadStream"));
    assert.ok(result.stdout.includes("close(callback"));
  });

  it("prints error for an unknown builtin", async () => {
    const result = await runCli(["node:not-a-real-builtin-zzz"]);
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes("Cannot import"));
  });

  // ── resolution from the current project ──────────────────────────────────────

  it("resolves a package from the current project when the CLI lives elsewhere", async () => {
    const project = join(FIXTURES_DIR, "project");
    const packageDir = join(project, "node_modules", "cwdclient");
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(
      join(packageDir, "package.json"),
      JSON.stringify({ name: "cwdclient", version: "1.0.0", type: "module", main: "index.js", types: "index.d.ts" }),
    );
    writeFileSync(join(packageDir, "index.js"), `
export class Client {
  run(input) {}
}
`);
    writeFileSync(join(packageDir, "index.d.ts"), `
export declare class Client {
  run(input: string): Promise<void>;
}
`);

    // The CLI binary sits in this repo; the package only exists in the fixture
    // project. Resolution must find it via the subprocess cwd, not via the
    // CLI's own node_modules or the (empty) cache.
    const result = await runCli(
      ["cwdclient:Client"],
      { AGENT_READABLE_CACHE: join(FIXTURES_DIR, "unused-cache") },
      project,
    );
    assert.equal(result.code, 0);
    assert.ok(result.stdout.includes("# Client"));
    assert.ok(result.stdout.includes("run(input: string): Promise<void>"));
  });

  it("hints at ./ when a package-like name is a local directory", async () => {
    mkdirSync(join(FIXTURES_DIR, "src", "widget"), { recursive: true });
    const result = await runCli(
      ["src/widget"],
      { AGENT_READABLE_CACHE: join(FIXTURES_DIR, "cache-hint") },
      FIXTURES_DIR,
    );
    assert.equal(result.code, 1);
    assert.ok(result.stderr.includes('did you mean "./src/widget"'));
  });
});
