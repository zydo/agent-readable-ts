# Getting Started

`agent-readable-ts` can be used as a library from TypeScript or JavaScript, and
as a CLI for inspecting local files or npm packages.

## Install

```sh
npm install agent-readable-ts
```

Node 20.6 or newer is required.

## Library Usage

```ts
import { agentHelp } from "agent-readable-ts";

console.log(agentHelp(SomeClass));        // class constructor
console.log(agentHelp(new SomeClass()));  // class instance
console.log(agentHelp(someFunction));     // function or arrow function
console.log(agentHelp({ a: 1 }));         // plain object
```

The programmatic API uses runtime JavaScript reflection. It can show public
members, parameter names when available, and `agentNotes()`/`agentHelp()` output,
but it cannot recover TypeScript-only types from compiled JavaScript.

## CLI Usage

The CLI can inspect installed npm packages, Node builtins, local JavaScript
files, and local TypeScript files.

```sh
npx agent-readable-ts commander
npx agent-readable-ts commander:Command
npx agent-readable-ts node:fs:ReadStream
npx agent-readable-ts ./src/widget.ts:Widget
```

`commander` is only an example target. Use any trusted installed package, local
module, or local TypeScript file.

Usage:

```sh
agent-readable-ts [--install] <package-name>[:<export-name>]
agent-readable-ts <module-path>[:<export-name>]
agent-readable-ts node:<builtin>[:<export-name>]
```

- `package-name`: an installed npm package, such as `commander`, `pino`, or
  `@scope/package`.
- `builtin`: a Node builtin module, such as `node:fs` or `node:util`. Type
  signatures come from `@types/node` when it is installed.
- `module-path`: a `.js`, `.mjs`, `.cjs`, or `.ts` file path relative to the
  current directory.
- `export-name`: the named export to document. Use dots for nested access, such
  as `Things.Helper`.
- `--install`: allow the CLI to fetch a package on demand when it is not
  installed locally.

If no export name is given for a package, all exports are listed. If no export
name is given for a file, the module namespace object is documented.

`.ts` files load through Node's built-in type stripping (enabled by default on
Node 22.18+). On older runtimes, register a TypeScript loader such as tsx first
(installed in the project — a global tsx is not visible to `--import`), for
example `NODE_OPTIONS="--import tsx" npx agent-readable-ts ./src/widget.ts:Widget`.

## One-Off CLI Use

Two tool options (`npx` and `pnpm`) — pick whichever matches your package manager. Each one-off command runs the CLI without adding a dependency to the current project, and the downloaded package is cached, so repeat runs start instantly. Replace `commander` with any installed package, Node builtin, or local file target.

To inspect the methods of a particular class, include the export name. For
example, in a project with `undici` installed, either command shows the
methods of `Request`, including inherited signatures such as
`text(): Promise<string>`.

```sh
npx agent-readable-ts undici:Request
pnpm dlx agent-readable-ts undici:Request
```

The one-off CLI reads declarations from the target project. If a library
ships its types separately, install its matching `@types` package in that
project. Methods without a resolvable declaration can still appear with
runtime parameter names alone. Repeating the command does not add types.

### npm

```sh
# One-off — npx fetches and caches the CLI
npx agent-readable-ts commander

# Repeated use — install once globally, then run the bare command
npm install -g agent-readable-ts
agent-readable-ts commander
```

### pnpm

```sh
# One-off — pnpm's equivalent of npx
pnpm dlx agent-readable-ts commander

# Repeated use — install once globally, then run the bare command
pnpm add -g agent-readable-ts
agent-readable-ts commander
```

`yarn dlx` and `bunx` work the same way.

## Your Own Project

One-off runs resolve packages from the current project's `node_modules` first and load local files by path, so your own code needs no install:

```sh
npx agent-readable-ts ./src/widget.ts:Widget
```

`.ts` files load through Node's built-in type stripping (enabled by default on Node 22.18+); on older runtimes register a loader such as tsx first — see [CLI Usage](#cli-usage).

## On-Demand Package Fetching

Packages are resolved in order: from the current project's `node_modules`, then
from the CLI's own install, then from the cache. This means one-off runs such as
`npx agent-readable-ts <package>` see the packages your project already has
installed. For anything not found, the CLI refuses to fetch unless `--install`
is passed:

```sh
npx agent-readable-ts --install left-pad
```

Fetched packages go into `~/.cache/agent-readable-ts`, or the directory named by
`AGENT_READABLE_CACHE`. They are never installed into the current project.

The install uses `npm install --ignore-scripts`, so package lifecycle scripts are
not run. Concurrent installs into the shared cache are serialized with a lock.
Cached packages load offline without requiring `--install` again.

## Security

The CLI imports packages and local modules in order to inspect them. Importing a
module executes its top-level code. Only inspect packages and files you trust to
run on your machine.
