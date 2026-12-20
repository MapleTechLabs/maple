import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { installProbes } from "../src/index.ts"

// Exercise literal path matching, normal fallback and late import after close.
const dir = realpathSync(mkdtempSync(join(tmpdir(), "maple [trial]+ ")))
const files = ["missing.ts", "closed.ts", "active.mjs"].map((name) => pathToFileURL(join(dir, name)))
for (const file of files) writeFileSync(file, "export function charge(provider) {return provider}")
const probes = installProbes(
	files.map((module, index) => ({
		module,
		id: "test." + index,
		name: index === 0 ? "missing" : "charge",
		parameters: ["provider"],
	})),
	{ allowValue: () => false },
)
try {
	const load = async (index: number) => {
		const file = files[index]
		assert.ok(file)
		const app = await import(file.href)
		assert.equal(app.charge("ok"), "ok")
	}
	await load(0)
	assert.deepEqual(probes.boundTargets(), [])
	await load(2)
	assert.deepEqual(probes.boundTargets(), ["test.2"])
	probes.close()
	await load(1)
	assert.deepEqual(probes.boundTargets(), ["test.2"])
} finally {
	probes.close()
	rmSync(dir, { recursive: true, force: true })
}
