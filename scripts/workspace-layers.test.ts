import { expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"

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
