/**
 * Parses each lockfile given on the command line and prints its package count and parse time.
 * Usage: bun lib/lockfiles/scripts/bench.ts bun.lock [more lockfiles...]
 */
import { floor } from "@maple/math"
import { readFileSync } from "node:fs"
import { Number as Num, Effect, Array as Arr } from "effect"
import { parseLockfile } from "../src/index.ts"

const RUNS = 5

const benchOne = (path: string) =>
	Effect.gen(function* () {
		const content = readFileSync(path, "utf8")
		const timings = yield* Effect.forEach(Array.from({ length: RUNS }), () =>
			Effect.gen(function* () {
				const start = performance.now()
				const parsed = yield* parseLockfile({ path, content })
				return { parsed, ms: Num.subtract(performance.now(), start) }
			}),
		)
		const sorted = Arr.map(timings, (t) => t.ms).sort((a, b) => Num.subtract(a, b))
		const first = timings[0]
		if (first === undefined) return
		const { parsed } = first
		// Without manifests some formats (yarn) cannot tell direct dependencies apart.
		const direct = Arr.some(parsed.packages, (p) => p.relation === "unknown")
			? "unknown"
			: String(Arr.filter(parsed.packages, (p) => p.relation === "direct").length)
		yield* Effect.log(
			`${
				`${path}: ${parsed.kind}, ${parsed.packages.length} packages (${direct} direct), ${Num.divideUnsafe(content.length, 1024).toFixed(0)} KiB, ` +
				`first ${first.ms.toFixed(1)} ms, median ${(sorted[floor(Num.divideUnsafe(RUNS, 2))] ?? 0).toFixed(1)} ms over ${RUNS} runs`
			}${parsed.warnings.length > 0 ? `, warnings: ${Arr.join(parsed.warnings, "; ")}` : ""}`,
		)
	})

const paths = process.argv.slice(2)
await Effect.runPromise(
	paths.length === 0
		? Effect.logError("usage: bun scripts/bench.ts <lockfile> [...]")
		: Effect.forEach(paths, benchOne, { discard: true }),
)
