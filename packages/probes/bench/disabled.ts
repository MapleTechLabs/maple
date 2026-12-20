import assert from "node:assert/strict"
import { performance } from "node:perf_hooks"
import { installProbes } from "../src/index.ts"

const module = new URL("./workload.ts", import.meta.url)
// SAFETY: the query string only gives the same workload a separate Node module cache entry.
const baseline = (await import(module.href + "?baseline")) as typeof import("./workload.ts")
const probes = installProbes(
	["checkout", "total"].map((name) => ({
		id: name,
		module,
		name,
		parameters: ["quantity"],
	})),
	{ allowValue: () => false },
)
const instrumented = await import("./workload.ts")
assert.deepEqual(probes.boundTargets().sort(), ["checkout", "total"])
let checksum = 0

function measure(fn: typeof baseline.total, count: number) {
	const start = performance.now()
	let sum = 0
	for (let i = 0; i < count; i++) sum += fn(100 + (i % 500), 1 + (i % 9))
	const elapsed = performance.now() - start
	checksum += sum
	return (elapsed * 1e6) / count
}

function median(samples: number[]) {
	return samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)] ?? 0
}

for (const phase of ["dormant", "stopped"]) {
	if (phase === "stopped") {
		for (const [index, target] of ["total", "checkout"].entries()) {
			probes.apply({
				revision: index,
				target,
				parameter: "quantity",
				expiresAt: Date.now() + 60_000,
				maxEvents: 1,
			})
			instrumented.checkout(42, 3)
		}
		probes.apply({ revision: 2, target: null })
	}
	for (const name of ["total", "checkout"] as const) {
		const count = name === "total" ? 3_000_000 : 200_000
		const plain = []
		const dormant = []
		for (let round = 0; round < 25; round++) {
			const first = round % 2 === 0
			const a = measure(first ? baseline[name] : instrumented[name], count)
			const b = measure(first ? instrumented[name] : baseline[name], count)
			if (round < 4) continue
			plain.push(first ? a : b)
			dormant.push(first ? b : a)
		}
		const before = median(plain)
		const after = median(dormant)
		console.log(
			`${phase} ${name}: ${before.toFixed(2)} → ${after.toFixed(2)} ns/call (${(after - before).toFixed(2)} ns, ${((after / before - 1) * 100).toFixed(2)}%)`,
		)
	}
}
assert.ok(checksum > 0)
probes.close()
