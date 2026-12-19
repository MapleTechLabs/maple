import { expect, it } from "vitest"
import { Array as Arr, Record as Rec } from "effect"
import { diffLogPatterns } from "./compare-log-patterns"

const log = (body: string, severityText = "INFO", serviceName = "checkout") => ({
	body,
	severityText,
	serviceName,
})

/** `n` logs of each steady template, with varying tokens so Drain masks them. */
const steady = (n: number) =>
	Arr.flatMap(Arr.range(1, n), (i) => [
		log(`GET /api/cart/${i} 200 in ${i % 90}ms`),
		log(`user ${1000 + i} logged in`),
		log(`flushed ${i} spans to exporter`),
	])

const repeat = (n: number, body: (i: number) => string, severity = "INFO") =>
	Arr.map(Arr.range(1, n), (i) => log(body(i), severity))

it("diffLogPatterns", () => {
	{
		// reports the span of time each sample covers
		const at = (ts: string) => ({ ...log("user 1 logged in"), timestamp: ts })
		const diff = diffLogPatterns(
			{ rows: [at("2026-09-24 05:58:00"), at("2026-09-24 05:59:30")], total: 2 },
			{ rows: [at("2026-09-24 06:00:10"), at("2026-09-24 06:03:00")], total: 2 },
		)
		expect.soft(diff.coverageBefore).toEqual({
			startTime: "2026-09-24 05:58:00",
			endTime: "2026-09-24 05:59:30",
		})
		expect.soft(diff.coverageAfter).toEqual({
			startTime: "2026-09-24 06:00:10",
			endTime: "2026-09-24 06:03:00",
		})
	}
	{
		// flags templates that disappeared or whose share moved, with the ratio
		const before = [
			...steady(1000),
			...repeat(100, (i) => `warmed cache shard ${i}`),
			...repeat(30, (i) => `retrying upstream call ${i}`),
		]
		const after = [...steady(1000), ...repeat(150, (i) => `retrying upstream call ${i}`)]
		const diff = diffLogPatterns(
			{ rows: before, total: before.length },
			{ rows: after, total: after.length },
		)

		const byChange = Rec.fromEntries(Arr.map(diff.patterns, (p) => [p.change, p]))
		expect.soft(byChange.gone?.template).toContain("warmed cache shard")
		expect.soft(byChange.gone?.ratio).toBeUndefined()
		expect.soft(byChange.up?.template).toContain("retrying upstream call")
		expect.soft(byChange.up?.ratio).toBeGreaterThan(4)
		// Emerging changes rank above faded ones.
		expect.soft(Arr.map(diff.patterns, (p) => p.change)).toEqual(["up", "gone"])
	}
})
