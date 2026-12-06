import { expect, test } from "bun:test"
import { existsSync, readFileSync } from "node:fs"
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

test("every bun script the root instructions name exists in that package", () => {
	const missing = [...instructions.matchAll(/\bbun (?:run )?(?:--cwd ([\w./-]+) )?([a-z][\w:-]*)/g)]
		.map(([, dir = ".", script = ""]) => ({ dir, script }))
		.filter(
			({ dir, script }) => !(dir === "." && BUN_BUILTINS.has(script)) && !scriptsOf(dir).has(script),
		)
	expect(missing).toEqual([])
})

test("every repo path the root instructions name exists", () => {
	const paths = [...instructions.matchAll(/`((?:apps|packages|lib|docs|scripts)\/[\w./-]+\.[a-z]+)`/g)].map(
		([, path = ""]) => path,
	)
	expect(paths.length).toBeGreaterThan(0)
	expect(paths.filter((path) => !existsSync(join(ROOT, path)))).toEqual([])
})
