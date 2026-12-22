import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { Schema } from "effect"

export interface BackendPackage {
	/** Without the `@maple/` scope, e.g. `backend-core`. */
	readonly name: string
	readonly dependencies: ReadonlyArray<string>
	readonly devDependencies: ReadonlyArray<string>
	/** Backend packages its shipped source imports. */
	readonly imports: ReadonlySet<string>
	/** Backend packages only its tests, fakes and fixtures import. */
	readonly testImports: ReadonlySet<string>
}

/** Bottom layer first. A package may depend only on layers below its own. */
export const BACKEND_LAYERS: ReadonlyArray<ReadonlyArray<string>> = [
	["backend-platform"],
	["backend-testing"],
	["backend-core"],
	["backend-vcs"],
	["backend-integrations", "backend-pr-review"],
	["backend-notifications"],
	["backend-errors"],
	["backend-alerting", "backend-observability", "backend-security"],
	["backend-cost"],
	["backend-lifecycle"],
]

/** Packages that still ship backend-testing as a runtime dependency although only tests use it. */
export const TESTING_DEPENDENCY_BASELINE: ReadonlySet<string> = new Set([
	"backend-alerting",
	"backend-cost",
	"backend-errors",
	"backend-integrations",
	"backend-notifications",
	"backend-security",
	"backend-vcs",
])

const TEST_FILE =
	/(?:\.(?:test|spec|oracle)\.[cm]?tsx?$|\.config\.[cm]?ts$|test-support|\/(?:test|testing|__tests__|__evals__|__fixtures__|fixtures)\/|\/fake-[^/]+$)/

export const isTestFile = (file: string) => TEST_FILE.test(file)

/** Backend packages a file imports: static, side-effect, dynamic, re-exports, `import()` types and mocks. */
export const backendImports = (source: string): ReadonlySet<string> =>
	new Set(
		[
			...source.matchAll(
				/(?:\bfrom\s*|\bimport\s*\(?\s*|\bmock\(\s*|\brequire\(\s*)["']@maple\/(backend-[a-z-]+)(?:\/[^"']*)?["']/g,
			),
		].map(([, name = ""]) => name),
	)

const Dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.String))
const decodeManifest = Schema.decodeUnknownSync(
	Schema.fromJsonString(Schema.Struct({ dependencies: Dependencies, devDependencies: Dependencies })),
)

const readBackendPackage = (root: string, name: string): BackendPackage => {
	const dir = join(root, "packages", name)
	const manifest = decodeManifest(readFileSync(join(dir, "package.json"), "utf8"))
	const backend = (dependencies: Record<string, string> = {}) =>
		Object.keys(dependencies)
			.filter((dependency) => dependency.startsWith("@maple/backend-"))
			.map((dependency) => dependency.slice("@maple/".length))
	// Skip node_modules before descending: the workspace links there lead through the whole repo.
	const files = readdirSync(dir, { withFileTypes: true })
		.filter((entry) => entry.name !== "node_modules" && entry.name !== "dist")
		.flatMap((entry) =>
			entry.isDirectory()
				? readdirSync(join(dir, entry.name), { recursive: true, encoding: "utf8" }).map((file) =>
						join(entry.name, file),
					)
				: [entry.name],
		)
		.filter((file) => /\.[cm]?tsx?$/.test(file))
	const imports = new Set<string>()
	const testImports = new Set<string>()
	for (const file of files) {
		const target = isTestFile(`/${file.replaceAll("\\", "/")}`) ? testImports : imports
		for (const found of backendImports(readFileSync(join(dir, file), "utf8"))) target.add(found)
	}
	return {
		name,
		dependencies: backend(manifest.dependencies),
		devDependencies: backend(manifest.devDependencies),
		imports,
		testImports,
	}
}

export const readBackendPackages = (root: string): ReadonlyArray<BackendPackage> =>
	readdirSync(join(root, "packages"))
		.filter(
			(name) => name.startsWith("backend-") && existsSync(join(root, "packages", name, "package.json")),
		)
		.map((name) => readBackendPackage(root, name))

const declared = ({ dependencies, devDependencies }: BackendPackage) => [
	...new Set([...dependencies, ...devDependencies]),
]

/** One dependency path per cycle, e.g. `a -> b -> a`. */
export const dependencyCycles = (packages: ReadonlyArray<BackendPackage>): ReadonlyArray<string> => {
	const byName = new Map(packages.map((entry) => [entry.name, entry]))
	const done = new Set<string>()
	const cycles: string[] = []
	const visit = (name: string, path: ReadonlyArray<string>) => {
		const seen = path.indexOf(name)
		if (seen >= 0) {
			cycles.push([...path.slice(seen), name].join(" -> "))
			return
		}
		const entry = byName.get(name)
		if (entry === undefined || done.has(name)) return
		for (const next of declared(entry)) visit(next, [...path, name])
		done.add(name)
	}
	for (const { name } of packages) visit(name, [])
	return cycles
}

export const layerViolations = (
	packages: ReadonlyArray<BackendPackage>,
	layers: ReadonlyArray<ReadonlyArray<string>>,
): ReadonlyArray<string> => {
	const rank = new Map(layers.flatMap((layer, index) => layer.map((name) => [name, index] as const)))
	return packages.flatMap((entry) => {
		const own = rank.get(entry.name)
		if (own === undefined) return [`${entry.name} has no layer in BACKEND_LAYERS`]
		return declared(entry)
			.filter((name) => (rank.get(name) ?? Infinity) >= own)
			.map((name) => `${entry.name} -> ${name} is not a lower layer`)
	})
}

export const manifestViolations = (packages: ReadonlyArray<BackendPackage>): ReadonlyArray<string> =>
	packages.flatMap(({ name, dependencies, devDependencies, imports, testImports }) => {
		const all = new Set([...dependencies, ...devDependencies])
		const used = new Set([...imports, ...testImports])
		return [
			...[...used]
				.filter((it) => it !== name && !all.has(it))
				.map((it) => `${name} imports ${it} undeclared`),
			...[...imports]
				.filter((it) => it !== name && !dependencies.includes(it) && devDependencies.includes(it))
				.map((it) => `${name} ships an import of ${it} but only has it in devDependencies`),
			...[...all]
				.filter((it) => !used.has(it))
				.map((it) => `${name} declares ${it} but never imports it`),
		]
	})

/** Packages with backend-testing in `dependencies` that no shipped source imports. */
export const testingDependencies = (packages: ReadonlyArray<BackendPackage>): ReadonlyArray<string> =>
	packages
		.filter(({ dependencies, imports }) => {
			return dependencies.includes("backend-testing") && !imports.has("backend-testing")
		})
		.map(({ name }) => name)
