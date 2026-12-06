import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import instructions from "../CLAUDE.md" with { type: "text" }

// The root instructions are the only agent text left; a renamed script or moved file must fail here, not mislead.
const ROOT = resolve(import.meta.dir, "..")

const scriptsOf = (dir: string): ReadonlySet<string> => {
	const manifest: { scripts?: Record<string, string> } = JSON.parse(
		readFileSync(join(ROOT, dir, "package.json"), "utf8"),
	)
	return new Set(Object.keys(manifest.scripts ?? {}))
}

const BUN_BUILTINS = new Set(["test", "install", "add", "x"])

// `--filter=<name>` names a package, not a directory: resolve it through the workspace manifests.
const dirOfPackage = (name: string): string =>
	["apps", "packages", "lib"]
		.flatMap((group) => readdirSync(join(ROOT, group)).map((entry) => `${group}/${entry}`))
		.find((dir) => {
			const manifest = join(ROOT, dir, "package.json")
			return existsSync(manifest) && JSON.parse(readFileSync(manifest, "utf8")).name === name
		}) ?? `<no package ${name}>`

test("every bun script the root instructions name exists in that package", () => {
	// Bare `bun test` is Bun's runner; `bun run test` and `bun --filter=<pkg> test` run the script.
	const commands = [
		...instructions.matchAll(/\bbun (run )?(?:--cwd ([\w./-]+) |--filter=(\S+) )?([a-z][\w:-]*)/g),
	].map(([, run, cwd, filter, script = ""]) => ({
		dir: filter === undefined ? (cwd ?? ".") : dirOfPackage(filter),
		script,
		builtin: run === undefined && filter === undefined && BUN_BUILTINS.has(script),
	}))
	const missing = commands.filter(
		({ dir, script, builtin }) =>
			!builtin && !(existsSync(join(ROOT, dir, "package.json")) && scriptsOf(dir).has(script)),
	)
	expect(commands.length).toBeGreaterThan(0)
	expect(missing).toEqual([])
})

test("every repo path the root instructions name exists", () => {
	const paths = [...instructions.matchAll(/`((?:apps|packages|lib|docs|scripts)\/[\w./-]+\.[a-z]+)`/g)].map(
		([, path = ""]) => path,
	)
	expect(paths.length).toBeGreaterThan(0)
	expect(paths.filter((path) => !existsSync(join(ROOT, path)))).toEqual([])
})
