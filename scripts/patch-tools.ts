#!/usr/bin/env bun
/**
 * The root `prepare`: patches oxlint and tsrs with the Effect rules (`effect-tsgo patch`).
 *
 * With `globalStore` every checkout on this machine shares those binaries. `patch` skips an
 * up-to-date binary, so `unpatch` is not needed, and the lock keeps two installs from patching at
 * once. Bun built-ins only: it also runs where nothing but the manifests is present (Docker).
 */
import { Database } from "bun:sqlite"
import { existsSync, readdirSync, realpathSync, renameSync } from "node:fs"
import { join } from "node:path"

const root = process.argv[2] ?? join(import.meta.dir, "..")
const LOCK_WAIT_MS = 120_000

/** Real directories of `tool` and of its platform packages beside it (`@<tool>/*`), which hold the binaries. */
const directoriesOf = (tool: string): ReadonlyArray<string> => {
	const dir = realpathSync(join(root, "node_modules", tool))
	const scope = join(dir, "..", `@${tool}`)
	const platforms = existsSync(scope) ? readdirSync(scope) : []
	return [dir, ...platforms.map((name) => realpathSync(join(scope, name)))]
}

const directories = [...new Set(["oxlint", "oxlint-tsgolint", "tsrs"].flatMap(directoriesOf))].sort()

// SQLite's file lock goes away with its process, so a killed install never blocks the next one.
// Every install takes the locks in the same (sorted) order, so two cannot wait on each other.
const locks = directories.map((dir) => {
	const lock = new Database(join(dir, ".effect-tsgo.lock"))
	lock.run(`PRAGMA busy_timeout = ${LOCK_WAIT_MS}`)
	lock.run("BEGIN EXCLUSIVE")
	return lock
})

// A patch killed between its rename and its copy leaves only the backup, which `patch` cannot read past.
for (const dir of directories
	.flatMap((path) => [path, join(path, "dist")])
	.filter((path) => existsSync(path)))
	for (const backup of readdirSync(dir).filter((name) => name.endsWith(".original"))) {
		const target = join(dir, backup.slice(0, -".original".length))
		if (!existsSync(target)) renameSync(join(dir, backup), target)
	}

const patch = Bun.spawnSync(
	[join(root, "node_modules/.bin/effect-tsgo"), "patch", "--no-typescript", "--oxlint", "--tsrs"],
	{ cwd: root, stdio: ["ignore", "inherit", "inherit"] },
)
for (const lock of locks) lock.close()
if (patch.exitCode !== 0)
	console.error("Patching oxlint and tsrs failed, see above. Retry with `bun run prepare`.")
process.exit(patch.exitCode ?? 1)
