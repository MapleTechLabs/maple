#!/usr/bin/env bash
# StrykerJS 10 over the file one oracle law owns, with only that law's test file as the suite and
# the law's work bound judging (lib/oracle/README.md, "Mutation runs").
#
#   scripts/oracle-mutation.sh <package dir> <law test file> <owned file> [report dir]
#
# The test and owned paths are relative to the package. STRYKER_HOME holds the scratch install
# (default ~/.cache/maple-stryker, private to the user; created when missing). STRYKER_INCREMENTAL names an incremental file to read
# and update, so a rerun only tests mutants whose code or tests changed. Reports land in the report
# dir (default .stryker-reports/<owned file name>): mutation.html, mutation.json, work.tsv.
set -euo pipefail

if (($# < 3)); then
	echo "usage: $0 <package dir> <law test file> <owned file> [report dir]" >&2
	exit 2
fi

root=$(git rev-parse --show-toplevel)
pkg=$(cd "$1" && pwd)
test=$2
mutate=$3
name=$(basename "$mutate" .ts)
out=${4:-$root/.stryker-reports/$name}
mkdir -p "$out"
out=$(cd "$out" && pwd)
home=${STRYKER_HOME:-${XDG_CACHE_HOME:-$HOME/.cache}/maple-stryker}
incremental=${STRYKER_INCREMENTAL:-$out/incremental.json}
# Absolute from the caller's directory: later steps run in other directories.
mkdir -p "$home" "$(dirname "$incremental")"
home=$(cd "$home" && pwd)
incremental=$(cd "$(dirname "$incremental")" && pwd)/$(basename "$incremental")

# Stryker needs TypeScript 5's JS API and this repo is on TypeScript 7, so it lives outside the repo.
# Pinned to 10: Work reads Stryker 10's runtime header.
if [[ ! -f "$home/node_modules/@stryker-mutator/core/bin/stryker.js" ]]; then
	mkdir -p "$home"
	(cd "$home" && npm init -y >/dev/null && npm i --no-audit --no-fund \
		@stryker-mutator/core@10 @stryker-mutator/vitest-runner@10 \
		@stryker-mutator/typescript-checker@10 typescript@5.9)
fi

config="$pkg/stryker.oracle.config.json"
vitest_config="$pkg/vitest.oracle-mutation.config.mts"
trap 'rm -f "$config" "$vitest_config"' EXIT

cat >"$vitest_config" <<EOF
import { defineConfig } from "vitest/config"

export default defineConfig({ test: { environment: "node", include: ["$test"] } })
EOF

cat >"$config" <<EOF
{
	"plugins": [
		"$home/node_modules/@stryker-mutator/vitest-runner/dist/src/index.js",
		"$home/node_modules/@stryker-mutator/typescript-checker/dist/src/index.js"
	],
	"testRunner": "vitest",
	"vitest": { "configFile": "vitest.oracle-mutation.config.mts" },
	"checkers": ["typescript"],
	"tsconfigFile": "tsconfig.json",
	"coverageAnalysis": "perTest",
	"mutate": ["$mutate"],
	"incremental": true,
	"incrementalFile": "$incremental",
	"reporters": ["clear-text", "progress", "html", "json"],
	"htmlReporter": { "fileName": "$out/mutation.html" },
	"jsonReporter": { "fileName": "$out/mutation.json" },
	"tempDirName": ".stryker-tmp"
}
EOF

# Stryker's incremental mode tracks the mutated file and the test file, not what the test imports
# (the law's model, lib/oracle, workspace deps, the lockfile). Drop saved verdicts when any of it changed.
dep_dirs=$(cd "$root" && bun -e '
	const { readdirSync, readFileSync, existsSync } = require("node:fs")
	const pkg = JSON.parse(readFileSync(process.argv[1] + "/package.json", "utf8"))
	const wanted = new Set(Object.entries({ ...pkg.dependencies, ...pkg.devDependencies })
		.filter(([, v]) => String(v).startsWith("workspace:")).map(([k]) => k))
	const dirs = ["lib", "packages"].flatMap((top) => readdirSync(top).map((d) => top + "/" + d))
	const hits = dirs.filter((d) => existsSync(d + "/package.json") &&
		wanted.has(JSON.parse(readFileSync(d + "/package.json", "utf8")).name))
	console.log(hits.join("\n"))
' "$pkg")
# shellcheck disable=SC2086 # one directory per word
deps=$(cd "$root" && { git ls-files -s -- "$pkg" lib/oracle $dep_dirs bun.lock package.json; git diff HEAD -- "$pkg" lib/oracle $dep_dirs bun.lock package.json; } \
	| grep -vF "$mutate" | git hash-object --stdin)
if [[ "$(cat "$incremental.deps" 2>/dev/null || true)" != "$deps" ]]; then
	rm -f "$incremental"
	echo "$deps" >"$incremental.deps"
fi

# A fresh work file: the dry run records each judged test's work, mutant runs judge against it.
rm -f "$out/work.tsv"
cd "$pkg"
MAPLE_ORACLE_WORK_FILE="$out/work.tsv" node "$home/node_modules/@stryker-mutator/core/bin/stryker.js" run "$config"
