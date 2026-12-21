import { describe, expect, it } from "@effect/vitest"
import { compileIngestRegex, INGEST_RULE_LIMITS } from "@maple/domain/ingest-rules"
import { Option, Array as Arr, String as Str } from "effect"
import { findAll } from "./detectors"
import { scanCut } from "./engine"
import { runCase } from "./conformance"
import { pattern } from "./fuzz-arbitraries"

// The preview, MCP and local mode run patterns on a backtracking engine. Every pattern the
// validator accepts must scan a full window of hostile text quickly, or one rule can hang them.
// One repetition is quadratic at worst (~300ms); two overlapping ones take minutes. 30 patterns
// here; the differential fuzz in the ingest-rust job runs the JS engine over 20,000 more.

const FILLERS = ["a", "1", " ", "é", "x."]
// Quadratic patterns scan the window in ~300ms locally but ~1.8s on a loaded CI runner; super-
// quadratic ones take minutes, so 5s separates the two without timing flakes.
const BUDGET_MS = 5000

describe("accepted patterns", () => {
	it.prop(
		"scan a full window of repetitive text within the budget",
		[pattern],
		([source]) => {
			const regex = Option.getOrThrow(compileIngestRegex(source))
			// Doubling lengths, so a cubic pattern fails within seconds instead of running for minutes.
			const slow = Arr.flatMap(FILLERS, (filler) => {
				const full = Str.repeat(INGEST_RULE_LIMITS.scanBytes)(filler)
				const window = Str.slice(0, scanCut(full))(full)
				const lengths = Arr.filter(
					[64, 128, 256, 512, 1024, 2048, 4096, 8192, window.length],
					(length) => length <= window.length,
				)
				const over = Arr.reduce<number, { length: number; elapsed: number } | null>(
					lengths,
					null,
					(found, length) => {
						if (found !== null) return found
						const start = performance.now()
						findAll(regex, Str.slice(0, length)(window), () => true)
						const elapsed = performance.now() - start
						return elapsed > BUDGET_MS ? { length, elapsed } : null
					},
				)
				return over === null
					? []
					: [`${JSON.stringify(filler)} x ${over.length}: ${over.elapsed.toFixed(0)}ms`]
			})
			expect(slow).toEqual([])
		},
		{ timeout: 60_000, arbitrary: { runs: 30 } },
	)
})

describe("a carried SampleRate", () => {
	it("that is a long run of digits ending in junk is read without backtracking", () => {
		const start = performance.now()
		const result = runCase({
			name: "a hostile SampleRate",
			salt: "fixture-salt",
			rules: [
				{
					signals: ["traces"],
					conditions: [{ field: "service_name", op: "eq", value: "api" }],
					action: { _tag: "drop", keepPercent: 50 },
				},
			],
			input: {
				signal: "traces",
				resource: { "service.name": "api" },
				attributes: { SampleRate: `${Str.repeat(32_000)("9")}x` },
				name: "GET /users",
				spanKind: "server",
				spanStatus: "ok",
				traceId: "a3ce929d0e0e47364bf92f3577b34da6",
			},
			expected: {},
		})
		// Not a number, so the span carries 1 and the 50% rule doubles it.
		expect(result).toMatchObject({ dropped: false, attributes: { SampleRate: "2" } })
		expect(performance.now() - start).toBeLessThan(250)
	})
})
