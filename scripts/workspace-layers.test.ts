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
