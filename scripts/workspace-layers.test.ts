import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import {
	BACKEND_LAYERS,
	type BackendPackage,
	backendImports,
	dependencyCycles,
	isTestFile,
	layerViolations,
	manifestViolations,
	readBackendPackages,
	TESTING_DEPENDENCY_BASELINE,
	testingDependencies,
} from "./lib/effect-backend-layers.ts"

// lib/* has no Maple knowledge and could ship on its own, so it depends only on other lib/* packages.
// A lib package that needs packages/* (say @maple/domain) belongs in packages/.
const ROOT = resolve(import.meta.dir, "..")

interface Manifest {
	readonly name: string
	readonly dependencies?: Record<string, string>
	readonly devDependencies?: Record<string, string>
	readonly peerDependencies?: Record<string, string>
}

const manifests = (dir: string): ReadonlyArray<Manifest> =>
	readdirSync(join(ROOT, dir))
		.map((name) => join(ROOT, dir, name, "package.json"))
		.filter(existsSync)
		.map((path): Manifest => JSON.parse(readFileSync(path, "utf8")))

test("lib/* packages depend on no packages/* package", () => {
	const appLayer = new Set(manifests("packages").map((manifest) => manifest.name))
	const offending = manifests("lib").flatMap((manifest) =>
		Object.keys({ ...manifest.dependencies, ...manifest.devDependencies, ...manifest.peerDependencies })
			.filter((dependency) => appLayer.has(dependency))
			.map((dependency) => `${manifest.name} -> ${dependency}`),
	)
	expect(offending).toEqual([])
})

const collectTsFiles = (dir: string): ReadonlyArray<string> => {
	const results: Array<string> = []
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === "dist") continue
		const full = join(dir, entry.name)
		if (entry.isDirectory()) {
			results.push(...collectTsFiles(full))
		} else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
			results.push(full)
		}
	}
	return results
}

test("apps/api, apps/ai and packages/backend* never import @maple/security-audit root", () => {
	// Root pulls 181 KB of vendored skill markdown, CJS validators, and the 6-phase audit engine.
	// Use `@maple/security-audit/{store,schema,ecosystems,scope-path}` instead.
	const rootImport = /from\s+["']@maple\/security-audit["']/
	const backendDirs = readdirSync(join(ROOT, "packages"))
		.filter((name) => name === "backend" || name.startsWith("backend-"))
		.map((name) => join(ROOT, "packages", name, "src"))
		.filter(existsSync)
	const dirs = [join(ROOT, "apps/api/src"), join(ROOT, "apps/ai/src"), ...backendDirs]
	const offending = dirs.flatMap((dir) =>
		collectTsFiles(dir)
			.filter((file) => rootImport.test(readFileSync(file, "utf8")))
			.map((file) => file.slice(ROOT.length + 1).replaceAll("\\", "/")),
	)
	expect(offending).toEqual([])
})

test("packages/domain does not depend on @maple/sourcemaps", () => {
	const domain: Manifest = JSON.parse(readFileSync(join(ROOT, "packages/domain/package.json"), "utf8"))
	const deps = Object.keys({
		...domain.dependencies,
		...domain.devDependencies,
		...domain.peerDependencies,
	})
	expect(deps).not.toContain("@maple/sourcemaps")
})

test("packages/backend-* form declared layers without cycles, and manifests match their imports", () => {
	const packages = readBackendPackages(ROOT)
	expect(packages.length).toBeGreaterThan(5)
	expect(dependencyCycles(packages)).toEqual([])
	expect(layerViolations(packages, BACKEND_LAYERS)).toEqual([])
	expect(manifestViolations(packages)).toEqual([])
	// Moving one of the baseline packages to devDependencies never fails; a new offender does.
	const offenders = testingDependencies(packages)
	expect(offenders.filter((name) => !TESTING_DEPENDENCY_BASELINE.has(name))).toEqual([])
	const fixed = [...TESTING_DEPENDENCY_BASELINE].filter((name) => !offenders.includes(name))
	if (fixed.length > 0) console.log(`Drop from TESTING_DEPENDENCY_BASELINE: ${fixed.join(", ")}`)
})

const fixture = (name: string, options: Partial<BackendPackage> = {}): BackendPackage => ({
	name,
	dependencies: [],
	devDependencies: [],
	imports: new Set(options.dependencies),
	testImports: new Set(options.devDependencies),
	...options,
})

test("backend package rules accept a layered graph", () => {
	const packages = [
		fixture("backend-a"),
		fixture("backend-testing", { dependencies: ["backend-a"] }),
		fixture("backend-b", { dependencies: ["backend-a"], devDependencies: ["backend-testing"] }),
		fixture("backend-c", { dependencies: ["backend-a", "backend-b"] }),
	]
	expect(dependencyCycles(packages)).toEqual([])
	expect(
		layerViolations(packages, [["backend-a"], ["backend-testing"], ["backend-b"], ["backend-c"]]),
	).toEqual([])
	expect(manifestViolations(packages)).toEqual([])
	expect(testingDependencies(packages)).toEqual([])
})

test("backend package rules reject cycles, upward and sibling edges, and packages without a layer", () => {
	const packages = [
		fixture("backend-a", { devDependencies: ["backend-c"] }),
		fixture("backend-b", { dependencies: ["backend-a"] }),
		fixture("backend-c", { dependencies: ["backend-b"] }),
		fixture("backend-new"),
	]
	expect(dependencyCycles(packages)).toEqual(["backend-a -> backend-c -> backend-b -> backend-a"])
	expect(layerViolations(packages, [["backend-a", "backend-b"], ["backend-c"]])).toEqual([
		"backend-a -> backend-c is not a lower layer",
		"backend-b -> backend-a is not a lower layer",
		"backend-new has no layer in BACKEND_LAYERS",
	])
})

test("backend package rules reject undeclared, unused, dev-only and test-only runtime dependencies", () => {
	const packages = [
		fixture("backend-a", { imports: new Set(["backend-a", "backend-b"]) }),
		fixture("backend-b", { dependencies: ["backend-c"], imports: new Set() }),
		fixture("backend-c", { devDependencies: ["backend-d"], imports: new Set(["backend-d"]) }),
		fixture("backend-d", {
			dependencies: ["backend-testing"],
			imports: new Set(),
			testImports: new Set(["backend-testing"]),
		}),
	]
	expect(manifestViolations(packages)).toEqual([
		"backend-a imports backend-b undeclared",
		"backend-b declares backend-c but never imports it",
		"backend-c ships an import of backend-d but only has it in devDependencies",
	])
	expect(testingDependencies(packages)).toEqual(["backend-d"])
})

test("backend imports cover every import form and ignore prose", () => {
	const source = [
		'import { a } from "@maple/backend-core/a"',
		'export * from "@maple/backend-vcs"',
		'import "@maple/backend-platform/env"',
		'type T = import("@maple/backend-errors/x").T',
		"vi.mock('@maple/backend-testing/y')",
		'Context.Service()("@maple/backend-cost/key")',
		'import { b } from "@maple/domain"',
	].join("\n")
	expect([...backendImports(source)].sort()).toEqual([
		"backend-core",
		"backend-errors",
		"backend-platform",
		"backend-testing",
		"backend-vcs",
	])
	expect(["/src/a.test.ts", "/src/x/fake-fleet.ts", "/test/setup.ts"].every(isTestFile)).toBe(true)
	expect(["/src/a.ts", "/src/latest.ts"].some(isTestFile)).toBe(false)
})
