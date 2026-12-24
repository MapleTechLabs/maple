#!/usr/bin/env bun
/**
 * `bun run check:installs`: resolves every `npm install` command in the docs, guides, integration
 * pages and skills against the live npm registry, each in an empty project, and fails on any npm
 * refuses. Unpinned commands break without a change here: a new major of one OpenTelemetry package
 * is enough to leave its peers unresolvable. It resolves only and installs nothing.
 */
import { exec } from "node:child_process"
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { installCommands } from "./install-commands"

const repo = fileURLToPath(new URL("../../..", import.meta.url))
const SOURCES = ["apps/landing/src", "skills"]
const CONCURRENCY = 6
const TIMEOUT_MS = 120_000

const sourceFiles = async (dir: string): Promise<ReadonlyArray<string>> => {
	const entries = await readdir(join(repo, dir), { withFileTypes: true, recursive: true })
	return entries
		.filter((entry) => entry.isFile() && /\.(?:mdx?|astro|ts)$/.test(entry.name))
		.filter((entry) => !entry.name.endsWith(".test.ts"))
		.map((entry) => join(entry.parentPath, entry.name))
}

/** npm's own explanation, or undefined when the command resolves. */
const resolveFailure = async (args: string): Promise<string | undefined> => {
	const dir = await mkdtemp(join(tmpdir(), "maple-install-"))
	await writeFile(join(dir, "package.json"), '{ "name": "check", "version": "1.0.0" }')
	const failure = await new Promise<string | undefined>((resolve) => {
		// A shell, because npm is a script on Windows. `installCommands` admits only package specs and flags.
		exec(
			`npm install --dry-run --ignore-scripts --no-audit --no-fund ${args.replaceAll("^", process.platform === "win32" ? "^^^^" : "^")}`,
			{ cwd: dir, timeout: TIMEOUT_MS },
			(error, _stdout, stderr) => resolve(error ? stderr.trim() || error.message : undefined),
		)
	})
	await rm(dir, { recursive: true, force: true })
	return failure
}

const pages = new Map<string, Array<string>>()
for (const file of (await Promise.all(SOURCES.map(sourceFiles))).flat()) {
	for (const args of installCommands(await readFile(file, "utf8"))) {
		const page = relative(repo, file).replaceAll("\\", "/")
		pages.set(args, [...(pages.get(args) ?? []), page])
	}
}
if (pages.size === 0) throw new Error("check-installs: found no install commands, so the scan is broken")

const queue = [...pages]
const failures: Array<string> = []
await Promise.all(
	Array.from({ length: CONCURRENCY }, async () => {
		for (let next = queue.shift(); next; next = queue.shift()) {
			const [args, files] = next
			// Retried once, so a registry hiccup is not reported as a broken page.
			const failure = (await resolveFailure(args)) && (await resolveFailure(args))
			if (failure)
				failures.push(
					`npm install ${args}\n  in ${files.join("\n     ")}\n${failure.split("\n").slice(0, 14).join("\n")}`,
				)
		}
	}),
)

if (failures.length > 0) {
	console.error(failures.join("\n\n"))
	console.error(`\n${failures.length} of ${pages.size} install commands do not resolve.`)
	process.exit(1)
}
console.log(`${pages.size} install commands resolve.`)
