#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 zydo and other agent-readable-ts contributors
# SPDX-License-Identifier: LicenseRef-MITNC-1.0
# Exercise the actual tarball, with no project-local CLI or TypeScript compiler.
set -euo pipefail
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
tarball="$work/$(npm pack --silent --ignore-scripts --pack-destination "$work")"
mkdir "$work/consumer"
cd "$work/consumer"
printf '{"name":"consumer","private":true}\n' > package.json
npm install --no-save --ignore-scripts --no-audit --no-fund undici@7.30.5

check() {
  local runner=$1
  shift
  export npm_config_cache="$work/$runner/npm" XDG_CACHE_HOME="$work/$runner/cache"
  export XDG_DATA_HOME="$work/$runner/data" AGENT_READABLE_CACHE="$work/$runner/packages"
  for pass in first repeat; do
    "$@" undici:Request > "$pass.md"
    grep -Fq 'text(): Promise<string>' "$pass.md"
    grep -Fq 'clone(): Request' "$pass.md"
    grep -Fq 'arrayBuffer(): Promise<ArrayBuffer>' "$pass.md"
  done
  cmp first.md repeat.md
  "$@" undici:Client > client.md
  grep -Fq 'connect(options: ClientConnectOptions): Promise<Dispatcher.ConnectData>' client.md
  grep -Fq 'dispatch(options: Dispatcher.DispatchOptions, handler: Dispatcher.DispatchHandler): boolean' client.md
}
check npm npx --yes --package="$tarball" agent-readable-ts
check pnpm npx --yes --package=pnpm@10.34.10 pnpm --package="$tarball" dlx agent-readable-ts
