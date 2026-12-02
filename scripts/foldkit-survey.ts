#!/usr/bin/env bun
/**
 * Foldkit reachability survey (docs/effect-ui-migration.md, Z3). Lists every tracked file that imports
 * `foldkit` or `@foldkit/*`, grouped by the most live root that reaches it:
 *
 * - live: the app (apps/web entry, boot, Workers, vite config), apps/local-ui, apps/landing or packages/email
 * - labs: only lab entries (`apps/web/src/lab/entries/**`) reach it
 * - parity: only native tests reach it (a Foldkit half a native test renders or reads data from)
 * - dead: nothing reaches it but its own Foldkit tests
 *
 * A test goes with the least live Foldkit module it imports; a native test that imports Foldkit is parity.
 *
 *   bun scripts/foldkit-survey.ts            totals per group
 *   bun scripts/foldkit-survey.ts --list     plus every file with its line count
 *   bun scripts/foldkit-survey.ts --json     one JSON object { group: [{ file, lines, test }] }
 *   bun scripts/foldkit-survey.ts --group labs --list   one group only
 */
import { execFileSync } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { dirname, join, normalize } from "node:path"
import { Option, Schema } from "effect"

type Group = "live" | "labs" | "parity" | "dead"
const GROUPS: ReadonlyArray<Group> = ["dead", "labs", "parity", "live"]
const RANK = { dead: 0, parity: 1, labs: 2, live: 3 } as const satisfies Record<Group, number>

const root = join(import.meta.dir, "..")
const args = process.argv.slice(2)
const wantList = args.includes("--list")
const wantJson = args.includes("--json")
const groupArg = args.indexOf("--group")
const onlyGroup = groupArg >= 0 ? args[groupArg + 1] : undefined

const tracked = execFileSync("git", ["ls-files", "*.ts", "*.tsx", "*.mts", "*.js", "*.mjs", "*.astro"], {
	cwd: root,
	encoding: "utf8",
	maxBuffer: 64 * 1024 * 1024,
})
	.split("\n")
	.filter((file) => file !== "" && existsSync(join(root, file)))

const sources = new Map(tracked.map((file) => [file, readFileSync(join(root, file), "utf8")] as const))
const FOLDKIT_IMPORT = /(?:from\s*|import\s*\(\s*|import\s+)["'](?:foldkit|@foldkit\/)[^"']*["']/
const foldkitFiles = tracked.filter(
	(file) => !file.endsWith(".astro") && FOLDKIT_IMPORT.test(sources.get(file) ?? ""),
)

const isSetup = (file: string) => file.endsWith("vitest-setup.ts")
const isTest = (file: string) => /\.(test|spec)\.(ts|tsx)$/.test(file) || file.includes("/__tests__/")
const isNativeTest = (file: string) =>
	file.includes("/native/") ||
	file.startsWith("packages/views/src/kit/") ||
	file.startsWith("apps/local-ui/") ||
	file.startsWith("apps/landing/") ||
	file.startsWith("packages/email/")

// --- module graph --------------------------------------------------------------------------------

const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.js"]
const fileAt = (base: string) =>
	EXTENSIONS.map((ext) => base + ext).find(
		(candidate) => /\.(ts|tsx|js|mjs|mts)$/.test(candidate) && sources.has(candidate),
	)

interface Manifest {
	readonly dir: string
	readonly exports: unknown
}
const decodeManifest = Schema.decodeUnknownOption(
	Schema.fromJsonString(
		Schema.Struct({ name: Schema.optional(Schema.String), exports: Schema.optional(Schema.Unknown) }),
	),
)
const manifests = new Map<string, Manifest>()
tracked
	.concat(execFileSync("git", ["ls-files", "*/package.json"], { cwd: root, encoding: "utf8" }).split("\n"))
	.filter((file) => /^(apps|packages|lib)\/[^/]+\/package\.json$/.test(file))
	.forEach((file) => {
		Option.match(decodeManifest(readFileSync(join(root, file), "utf8")), {
			onNone: () => undefined,
			onSome: (json) => {
				if (json.name !== undefined)
					manifests.set(json.name, { dir: dirname(file), exports: json.exports })
			},
		})
	})

const exportTarget = (value: unknown): string | undefined => {
	if (typeof value === "string") return value
	if (value === null || typeof value !== "object") return undefined
	const conditions = new Map<string, unknown>(Object.entries(value))
	return exportTarget(
		conditions.get("source") ??
			conditions.get("types") ??
			conditions.get("import") ??
			conditions.get("default") ??
			conditions.get("bun"),
	)
}

const resolveWorkspace = (spec: string) => {
	const parts = spec.split("/")
	const manifest = manifests.get(parts.slice(0, 2).join("/"))
	if (manifest === undefined) return undefined
	const sub = parts.slice(2).join("/")
	const key = sub === "" ? "." : `./${sub}`
	const exportsMap =
		manifest.exports !== null && typeof manifest.exports === "object"
			? new Map<string, unknown>(Object.entries(manifest.exports))
			: new Map<string, unknown>()
	const exact = exportTarget(exportsMap.get(key))
	if (exact !== undefined) return fileAt(normalize(join(manifest.dir, exact)))
	const wildcard = [...exportsMap.entries()].find(([pattern]) => {
		const [pre = "", post = ""] = pattern.split("*")
		return pattern.includes("*") && key.startsWith(pre) && key.endsWith(post)
	})
	if (wildcard !== undefined) {
		const [pattern, value] = wildcard
		const [pre = "", post = ""] = pattern.split("*")
		const target = exportTarget(value)
		if (target !== undefined)
			return fileAt(
				normalize(
					join(manifest.dir, target.replace("*", key.slice(pre.length, key.length - post.length))),
				),
			)
	}
	return fileAt(join(manifest.dir, sub === "" ? "src/index" : sub))
}

const resolveSpec = (from: string, raw: string) => {
	const spec = raw.split("?")[0] ?? raw
	if (spec.startsWith(".")) return fileAt(normalize(join(dirname(from), spec)))
	if (spec.startsWith("@/")) {
		const app = /^(apps|packages)\/[^/]+/.exec(from)?.[0]
		return app === undefined ? undefined : fileAt(join(app, "src", spec.slice(2)))
	}
	if (spec.startsWith("@maple/") || spec.startsWith("@maple-dev/")) return resolveWorkspace(spec)
	return undefined
}

const IMPORT = /(?:from|import)\s*\(?\s*["']([^"']+)["']/g
const transpilers = {
	ts: new Bun.Transpiler({ loader: "ts" }),
	tsx: new Bun.Transpiler({ loader: "tsx" }),
	js: new Bun.Transpiler({ loader: "js" }),
}
/** Runtime imports only (type-only imports drop out); Astro and other non-script files by regex. */
const importsOf = (file: string, source: string): ReadonlyArray<string> => {
	const ext = /\.(tsx?|m?js|mts)$/.exec(file)?.[1]
	if (ext === undefined) return [...source.matchAll(IMPORT)].map((match) => match[1] ?? "")
	const transpiler =
		ext === "tsx" ? transpilers.tsx : ext === "ts" || ext === "mts" ? transpilers.ts : transpilers.js
	return transpiler.scanImports(source.replace(/^#!.*/, "")).map((entry) => entry.path)
}
const edges = new Map(
	tracked.map(
		(file) =>
			[
				file,
				importsOf(file, sources.get(file) ?? "").flatMap((spec) => {
					const target = resolveSpec(file, spec)
					return target === undefined ? [] : [target]
				}),
			] as const,
	),
)

const reach = (start: ReadonlyArray<string>) => {
	const seen = new Set<string>()
	const stack = [...start]
	while (stack.length > 0) {
		const file = stack.pop()
		if (file === undefined || seen.has(file)) continue
		seen.add(file)
		stack.push(...(edges.get(file) ?? []))
	}
	return seen
}

// --- roots and groups ----------------------------------------------------------------------------

const live = reach([
	...["entry.ts", "boot.ts", "worker-entry.ts", "worker.ts"].map((name) => `apps/web/src/${name}`),
	"apps/web/vite.config.ts",
	...["entry.ts", "worker-entry.ts", "worker.ts"].map((name) => `apps/local-ui/src/${name}`),
	"apps/local-ui/vite.config.ts",
	...tracked.filter(
		(file) => (file.startsWith("apps/landing/") || file.startsWith("packages/email/")) && !isTest(file),
	),
])
const labs = reach(tracked.filter((file) => file.startsWith("apps/web/src/lab/entries/") && !isTest(file)))
const nativeTests = tracked.filter((file) => isTest(file) && isNativeTest(file))
const parity = reach(nativeTests)

const moduleGroup = (file: string): Group =>
	live.has(file)
		? "live"
		: labs.has(file)
			? "labs"
			: parity.has(file) && !nativeTests.includes(file)
				? "parity"
				: "dead"

const groupOf = new Map<string, Group>()
foldkitFiles
	.filter((file) => !isTest(file))
	.forEach((file) => groupOf.set(file, isSetup(file) ? "live" : moduleGroup(file)))
foldkitFiles.filter(isTest).forEach((file) => {
	if (isNativeTest(file)) return groupOf.set(file, "parity")
	const imported = (edges.get(file) ?? []).flatMap((dep) => {
		const group = groupOf.get(dep)
		return group === undefined || isTest(dep) ? [] : [group]
	})
	const least = imported.reduce<Group | undefined>(
		(best, group) => (best === undefined || RANK[group] < RANK[best] ? group : best),
		undefined,
	)
	return groupOf.set(file, least ?? "dead")
})

const lineCount = (file: string) => (sources.get(file) ?? "").split("\n").length - 1
const rows = GROUPS.map((group) => {
	const files = [...groupOf.entries()]
		.filter(([, g]) => g === group)
		.map(([file]) => ({ file, lines: lineCount(file), test: isTest(file) }))
		.sort((a, b) => a.file.localeCompare(b.file))
	return { group, files }
}).filter((row) => onlyGroup === undefined || row.group === onlyGroup)

if (wantJson) {
	console.log(JSON.stringify(Object.fromEntries(rows.map((row) => [row.group, row.files])), null, 1))
} else {
	const sum = (files: ReadonlyArray<{ lines: number }>) => files.reduce((total, f) => total + f.lines, 0)
	console.log(`${foldkitFiles.length} files import foldkit or @foldkit/*`)
	rows.forEach(({ group, files }) => {
		const tests = files.filter((f) => f.test)
		console.log(
			`${group.padEnd(7)} ${String(files.length).padStart(5)} files ${String(sum(files)).padStart(8)} lines  (tests ${tests.length}, ${sum(tests)} lines)`,
		)
		if (wantList)
			files.forEach((f) =>
				console.log(`  ${String(f.lines).padStart(6)}  ${f.file}${f.test ? "  [test]" : ""}`),
			)
	})
}
