/**
 * Fails when an `npm install` the docs, skills or integration pages print does not resolve in an empty
 * project, as when a package's new major no longer fits the one beside it. Only resolves: nothing is
 * installed and no package script runs.
 *
 *   bun run docs:installs
 */
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { $, Glob } from "bun"
import { Array as Arr, Effect, Option, Record as Rec, String as Str } from "effect"

const SOURCES = [
	"apps/landing/src/content/**/*.{md,mdx}",
	"apps/landing/src/lib/*.ts",
	"apps/landing/src/pages/**/*.astro",
	"skills/**/*.md",
	"packages/*/README.md",
	"docs/**/*.md",
]
const CONCURRENCY = 8

// The arguments run to the end of the line, or over every line that ends in a backslash.
const INSTALL = /\bnpm (?:install|i) ((?:\\\n|[^\n`"'\\])+)/gu
const PACKAGE = /^(?:@[\w.-]+\/)?[\w.-]+(?:@[\w.^~<>=*-]+)?$/u

interface Install {
	readonly packages: string
	readonly at: string
}

const files = Arr.flatMap(SOURCES, (pattern) => Arr.fromIterable(new Glob(pattern).scanSync(".")))

const installsOf = (file: string, text: string): ReadonlyArray<Install> =>
	Arr.flatMap(Arr.fromIterable(text.matchAll(INSTALL)), (match) => {
		const words = Arr.filter(Str.split(/[\s\\]+/u)(match[1] ?? ""), Str.isNonEmpty)
		const packages = Arr.filter(words, (word) => !Str.startsWith("-")(word))
		const isGlobal = Arr.some(words, (word) => word === "-g" || word === "--global")
		// Prose that goes on after the command, a path or a placeholder is not a list of packages.
		if (isGlobal || packages.length === 0 || !Arr.every(packages, (name) => PACKAGE.test(name))) return []
		const line = text.slice(0, match.index).split("\n").length
		return [{ packages: Arr.join(packages, " "), at: `${file}:${line}` }]
	})

const installs = Rec.toEntries(
	Arr.groupBy(
		Arr.flatten(
			await Promise.all(Arr.map(files, async (file) => installsOf(file, await Bun.file(file).text()))),
		),
		(install) => install.packages,
	),
)

/** npm's reason when it cannot resolve the packages together. */
const failureOf = async (packages: string): Promise<Option.Option<string>> => {
	const project = await mkdtemp(join(tmpdir(), "maple-docs-install-"))
	await Bun.write(join(project, "package.json"), '{ "private": true }')
	const { exitCode, stderr } =
		await $`npm install --package-lock-only --ignore-scripts --no-audit --no-fund ${Str.split(" ")(packages)}`
			.cwd(project)
			.quiet()
			.nothrow()
	await rm(project, { recursive: true })
	if (exitCode === 0) return Option.none()
	const reasons = Arr.filter(Str.split("\n")(stderr.toString()), (line) =>
		/code |Found:|^npm error\s+peer |404/u.test(line),
	)
	return Option.some(Arr.join(Arr.map(Arr.take(reasons, 3), Str.replace("npm error", "    ")), "\n"))
}

const results = await Effect.runPromise(
	Effect.forEach(
		installs,
		([packages, places]) =>
			Effect.map(
				Effect.promise(() => failureOf(packages)),
				Option.map((reason) => ({ packages, places, reason })),
			),
		{ concurrency: CONCURRENCY },
	),
)

const broken = Arr.getSomes(results)
Arr.forEach(broken, ({ packages, places, reason }) => {
	console.error(`npm install ${packages}\n${reason}`)
	Arr.forEach(places, ({ at }) => console.error(`  ${at}`))
})
if (broken.length > 0) {
	console.error(`${broken.length} of ${installs.length} documented installs do not resolve.`)
	process.exit(1)
}
console.log(`All ${installs.length} documented installs resolve.`)
