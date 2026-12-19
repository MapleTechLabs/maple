import { execFileSync, spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { formatRepoTree, REPO_TREE_COMMAND } from "./repo-tree"
import { Array as Arr, String as Str } from "effect"

const repoWith = (files: ReadonlyArray<string>) => {
	const dir = mkdtempSync(join(tmpdir(), "repo-tree-"))
	execFileSync("git", ["init", "--quiet", dir])
	Arr.forEach(files, (file) => {
		mkdirSync(join(dir, file, ".."), { recursive: true })
		writeFileSync(join(dir, file), "x\n")
	})
	execFileSync("git", ["-C", dir, "add", "-A"])
	return dir
}

const treeOf = (dir: string) => {
	const probe = spawnSync(REPO_TREE_COMMAND.command, [...REPO_TREE_COMMAND.args], {
		cwd: dir,
		encoding: "utf8",
	})
	return formatRepoTree(probe.stdout, false)
}

it("the repository tree", () => {
	// lists tracked directories to depth 3 as an indented tree, without files
	const dir = repoWith([
		"README.md",
		"apps/api/src/routes/keys.ts",
		"apps/api-gateway/index.ts",
		"packages/domain/src/auth.ts",
	])
	expect
		.soft(Str.split("\n")(treeOf(dir)))
		.toEqual(["apps/", "  api/", "    src/", "  api-gateway/", "packages/", "  domain/", "    src/"])

	// drops depth before breadth when the repository is over the budget
	const top = Array.from({ length: 30 }, (_, i) => `pkg-${Str.padStart(2, "0")(String(i))}`)
	const listing = Arr.join(
		Arr.flatMap(top, (name) => [name, `${name}/src`, `${name}/src/internal`]),
		"\n",
	)
	const tree = formatRepoTree(listing, false, 600)
	expect.soft(new TextEncoder().encode(tree).length).toBeLessThanOrEqual(600)
	expect.soft(Arr.every(top, (name) => Str.includes(`${name}/`)(tree))).toBe(true)
	expect.soft(tree).not.toContain("internal/")
	expect.soft(tree).toContain("use list_files")

	// drops a half-printed last line from a cut listing
	expect
		.soft(formatRepoTree("apps\npackages\npack", true))
		.toBe("apps/\npackages/\n(deeper or further directories omitted: use list_files)")
})
