#!/usr/bin/env bun
/**
 * Format, lint and typecheck only what this branch changes: the files that differ from where it left
 * origin/main, uncommitted and untracked ones included, and the workspaces that hold them.
 *
 *   bun run check:changed         # check
 *   bun run check:changed --fix   # format the files first
 *
 * CI lints the branch merged with main and typechecks every workspace, so a change to a shared
 * package's types still needs `bun typecheck`.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join } from "node:path"

const root = join(import.meta.dir, "..")
const LANES = 4

const git = (...args: ReadonlyArray<string>) => {
	const run = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "inherit" })
	if (run.exitCode !== 0) process.exit(run.exitCode ?? 1)
	return run.stdout.toString()
}
const paths = (listing: string) => listing.split("\0").filter((path) => path.length > 0)

const base = git("merge-base", "HEAD", "origin/main").trim()
const changed = [
	...new Set([
		...paths(git("diff", "--name-only", "-z", "--diff-filter=d", base)),
		...paths(git("ls-files", "-z", "--others", "--exclude-standard")),
	]),
].filter((path) => existsSync(join(root, path)))

const formatted = changed.filter((path) => /\.(?:[cm]?[jt]sx?|jsonc?|css|md|mdx|ya?ml)$/.test(path))
const linted = changed.filter((path) => /\.[cm]?[jt]sx?$/.test(path))

/** The nearest directory above `path` whose package.json has a typecheck script. */
const workspaceOf = (path: string): string | null => {
	const dir = dirname(path)
	if (dir === ".") return null
	const manifest = join(root, dir, "package.json")
	return existsSync(manifest) && /"typecheck"\s*:/.test(readFileSync(manifest, "utf8"))
		? dir
		: workspaceOf(dir)
}
const workspaces = [...new Set(linted.map(workspaceOf))].filter((dir) => dir !== null).sort()

// The root's own programs, as CI typechecks them; no workspace's typecheck covers these files.
const programs = [
	{ tsconfig: "scripts/tsconfig.json", covers: /^scripts\/.*\.ts$/ },
	{
		tsconfig: "tsconfig.alchemy.json",
		covers: /^(?:(?:apps\/[^/]+\/)?alchemy\.run\.ts|test\/alchemy\/.*\.ts|tsconfig\.alchemy\.json)$/,
	},
].filter(({ covers }) => changed.some((path) => covers.test(path)))

// oxfmt given no files formats the whole repo, and oxlint lints it.
if (process.argv.includes("--fix") && formatted.length > 0) {
	const run = Bun.spawnSync(["bunx", "oxfmt", ...formatted], {
		cwd: root,
		stdio: ["ignore", "ignore", "inherit"],
	})
	if (run.exitCode !== 0) process.exit(run.exitCode ?? 1)
}

const checks = [
	...(formatted.length === 0
		? []
		: [
				{
					name: `format (${formatted.length} files)`,
					command: ["bunx", "oxfmt", "--check", ...formatted],
				},
			]),
	...(linted.length === 0
		? []
		: [
				{
					name: `lint (${linted.length} files)`,
					command: ["bunx", "oxlint", "-c", ".oxlintrc.effect.json", "--quiet", ...linted],
				},
			]),
	...workspaces.map((dir) => ({
		name: `typecheck ${dir}`,
		command: ["bun", "run", "--cwd", dir, "typecheck"],
	})),
	...programs.map(({ tsconfig }) => ({
		name: `typecheck ${tsconfig}`,
		command: ["bunx", "tsrs", "-p", tsconfig],
	})),
]
if (checks.length === 0) console.log("Nothing changed since origin/main.")

const queue = checks.values()
let failures = 0
await Promise.all(
	Array.from({ length: LANES }, async () => {
		for (const { name, command } of queue) {
			const run = Bun.spawn(command, { cwd: root, stdout: "pipe", stderr: "pipe" })
			const [stdout, stderr, code] = await Promise.all([
				new Response(run.stdout).text(),
				new Response(run.stderr).text(),
				run.exited,
			])
			console.log(`${code === 0 ? "ok  " : "FAIL"} ${name}`)
			if (code === 0) continue
			failures += 1
			console.log((stdout + stderr).trimEnd())
		}
	}),
)
process.exit(failures === 0 ? 0 : 1)
