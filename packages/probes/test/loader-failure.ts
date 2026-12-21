import assert from "node:assert/strict"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { install } from "../src/loader.ts"

const dir = realpathSync(mkdtempSync(join(tmpdir(), "maple-transform-")))
const file = pathToFileURL(join(dir, "payments.mjs"))
const target = { module: file, id: "charge", name: "charge", parameters: ["provider"] }
let attempts = 0
const fail = () => {
	attempts++
	throw new Error("private source excerpt")
}
const first = install([target], fail, { allowValue: () => false })
const second = install([target], fail, { allowValue: () => false })
try {
	writeFileSync(file, "export function charge(provider) { return provider }")
	const app = await import(file.href)
	assert.equal(app.charge("ok"), "ok")
	assert.equal(attempts, 2)
	assert.deepEqual(first.boundTargets(), [])
	assert.deepEqual(second.boundTargets(), [])
} finally {
	first.close()
	second.close()
	rmSync(dir, { recursive: true, force: true })
}
