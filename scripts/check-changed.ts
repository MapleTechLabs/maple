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
import { existsSync } from "node:fs"
import { join } from "node:path"
import { isTypechecked, isWholeRepo, programsOf, workspaceOf } from "./lib/check-changed.ts"

const root = join(import.meta.dir, "..")
const LANES = 4

const git = (...args: ReadonlyArray<string>) => {
	const run = Bun.spawnSync(["git", ...args], { cwd: root, stderr: "inherit" })
	if (run.exitCode !== 0) process.exit(run.exitCode ?? 1)
	return run.stdout.toString()
}
const paths = (listing: string) => listing.split("\0").filter((path) => path.length > 0)

const base = git("merge-base", "HEAD", "origin/main").trim()
// Deleted files too, and both names of a renamed one: what imported them has to typecheck without them.
const changed = [
	...new Set([
		...paths(git("diff", "--name-only", "-z", "--no-renames", base)),
		...paths(git("ls-files", "-z", "--others", "--exclude-standard")),
	]),
]
const present = changed.filter((path) => existsSync(join(root, path)))

const formatted = present.filter((path) => /\.(?:[cm]?[jt]sx?|jsonc?|css|md|mdx|ya?ml)$/.test(path))
const linted = present.filter((path) => /\.[cm]?[jt]sx?$/.test(path))

const workspaces = [...new Set(changed.filter(isTypechecked).map((path) => workspaceOf(root, path)))]
	.filter((dir) => dir !== null)
	.sort()

// oxfmt given no files formats the whole repo, and oxlint lints it.
if (process.argv.includes("--fix") && formatted.length > 0) {
	const run = Bun.spawnSync(["bunx", "oxfmt", ...formatted], {
		cwd: root,
		stdio: ["ignore", "ignore", "inherit"],
	})
	if (run.exitCode !== 0) process.exit(run.exitCode ?? 1)
}

const programs = programsOf(changed)
const prerequisites = [
	// Lint and the root programs read these packages' types from `dist`, and without it lint sees `any`.
	...(programs.length > 0 || linted.length > 0
		? [
				[
					"bunx",
					"turbo",
					"run",
					"build",
					"--output-logs=errors-only",
					"--filter=@maple-dev/effect-sdk",
					"--filter=@maple-dev/probes",
					"--filter=@maple-dev/alchemy",
					"--filter=@maple-dev/browser",
				],
			]
		: []),
	// Landing's messages are generated too.
	...(linted.some((path) => path.startsWith("apps/landing/"))
		? [["bun", "run", "--cwd", "apps/landing", "sync:i18n"]]
		: []),
]
for (const command of prerequisites) {
	const run = Bun.spawnSync(command, { cwd: root, stdout: "pipe", stderr: "pipe" })
	if (run.exitCode === 0) continue
	console.log(`FAIL ${command.join(" ")}\n${run.stdout.toString()}${run.stderr.toString()}`)
	process.exit(1)
}

const fileChecks = [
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
]
const typechecks = [
	// Through turbo, which first builds the packages whose types come from `dist`.
	...(workspaces.length === 0
		? []
		: [
				{
					name: `typecheck ${workspaces.join(", ")}`,
					command: [
						"bunx",
						"turbo",
						"run",
						"typecheck",
						"--output-logs=errors-only",
						...workspaces.map((dir) => `--filter=./${dir}`),
					],
				},
			]),
	...programs.map((tsconfig) => ({
		name: `typecheck ${tsconfig}`,
		command: ["bunx", "tsrs", "--checkers", "1", "--incremental", "-p", tsconfig],
	})),
]
if (fileChecks.length + typechecks.length === 0)
	console.log("No changed file here is one this formats, lints or typechecks.")

if (changed.some(isWholeRepo))
	console.log("note A root manifest changed, which can affect every workspace: run `bun typecheck` too.")

let failures = 0
const runAll = async (checks: ReadonlyArray<{ name: string; command: ReadonlyArray<string> }>) => {
	const queue = checks.values()
	await Promise.all(
		Array.from({ length: LANES }, async () => {
			for (const { name, command } of queue) {
				const run = Bun.spawn([...command], { cwd: root, stdout: "pipe", stderr: "pipe" })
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
}
// In turn: a typecheck may regenerate files that lint reads.
await runAll(fileChecks)
await runAll(typechecks)
process.exit(failures === 0 ? 0 : 1)
