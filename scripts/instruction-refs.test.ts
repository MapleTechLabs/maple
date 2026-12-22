import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import instructions from "../CLAUDE.md" with { type: "text" }
import { deadLinks, docLinks, headingAnchors, markdownFiles } from "./lib/doc-links.ts"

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

test("every relative link in the docs, README and root instructions resolves", () => {
	const files = [...markdownFiles(ROOT, "docs"), "README.md", "CLAUDE.md", "AGENTS.md"]
	expect(files.length).toBeGreaterThan(50)
	expect(deadLinks(ROOT, files)).toEqual([])
})

test("link extraction skips URLs, code and comments", () => {
	const markdown = [
		"[a](./a.md#L3) and [url](https://example.com/x) and [mail](mailto:x@example.com)",
		'`[code](nope.md)` ``[more ` code](nope.md)`` [titled](b.md "Title") [angle](<c d.md>)',
		"",
		"```md",
		"[fenced](nope.md)",
		"```",
		"",
		"    [indented](nope.md)",
		"",
		"- ```md",
		"  [list fence](nope.md)",
		"  ```",
		"",
		"  [list paragraph](list.md)",
		"",
		"<!--",
		"```",
		"[hidden](nope.md) -->",
		"",
		"```inline``` [after an inline span](after.md) [reference][ref] ![image](img.png)",
		"",
		"| cell |",
		"| --- |",
		"| [cell](cell.md) |",
		"",
		'<img src=".github/hero.png" alt="x">',
		"",
		"[ref]: ./routes/(group)/page.ts",
		"",
		"~~~",
		"[unclosed fence](nope.md)",
	].join("\n")
	expect(docLinks(markdown)).toEqual([
		"./a.md#L3",
		"b.md",
		"c%20d.md",
		"list.md",
		"after.md",
		"./routes/(group)/page.ts",
		"img.png",
		"cell.md",
		".github/hero.png",
	])
})

test("heading anchors follow GitHub's slugs", () => {
	const markdown =
		'# Route extraction & fallback\n## `--score` [rule](x.md)\n## Same\n## Same\n```\n# not one\n```\n<a id="API"></a>\n'
	expect([...headingAnchors(markdown)].sort()).toEqual([
		"--score-rule",
		"api",
		"route-extraction--fallback",
		"same",
		"same-1",
	])
})

test("dead files, lines and headings are reported, live ones and directories are not", () => {
	const root = mkdtempSync(join(tmpdir(), "doc-links-"))
	try {
		mkdirSync(join(root, "docs/dir"), { recursive: true })
		writeFileSync(join(root, "docs/target.md"), "# Here\ntext\n")
		writeFileSync(join(root, "code.ts"), "one\ntwo\n")
		const live = [
			"target.md",
			"target.md#here",
			"#own",
			"./dir",
			"../code.ts#L2",
			"../code.ts#L1-L2",
			"/code.ts",
		]
		const dead = [
			"gone.md",
			"target.md#gone",
			"../code.ts#L3",
			"../code.ts#L1-L9",
			"./dir#x",
			"../../out.md",
		]
		const page = ["# Own", ...[...live, ...dead].map((target) => `[x](${target})`)].join("\n\n")
		writeFileSync(join(root, "docs/page.md"), page)
		expect(deadLinks(root, ["docs/page.md"])).toEqual([
			"docs/page.md: gone.md (missing target)",
			"docs/page.md: target.md#gone (missing heading)",
			"docs/page.md: ../code.ts#L3 (line past the end of the file)",
			"docs/page.md: ../code.ts#L1-L9 (line past the end of the file)",
			"docs/page.md: ./dir#x (directory has no anchors)",
			"docs/page.md: ../../out.md (points outside the repository)",
		])
	} finally {
		rmSync(root, { recursive: true, force: true })
	}
})
