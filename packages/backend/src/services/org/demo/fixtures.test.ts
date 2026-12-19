import { describe, expect, it } from "vitest"
import { generateDemoRows } from "./fixtures"
import { DateTime, Option, Effect, Random, Array as Arr, String as Str } from "effect"

describe("generateDemoRows metrics", () => {
	const rows = Effect.runSync(
		Effect.gen(function* () {
			const random = yield* Random.Random
			return generateDemoRows({
				orgId: "org_test",
				hours: 2,
				ratePerHour: 10,
				random: () => random.nextDoubleUnsafe(),
			})
		}).pipe(Random.withSeed("demo-fixtures")),
	)

	it("emits runtime gauge and sum metrics alongside traces/logs", () => {
		expect.soft(rows.metricGaugeRows.length).toBeGreaterThan(0)
		expect.soft(rows.metricSumRows.length).toBeGreaterThan(0)
		// The demo dashboards chart these by name.
		expect
			.soft(Arr.map(rows.metricGaugeRows, (r) => r.metric_name))
			.toEqual(
				expect.arrayContaining([
					"v8js.memory.heap.used",
					"v8js.resource.active",
					"nodejs.eventloop.delay.max",
				]),
			)
		expect
			.soft(Arr.map(rows.metricSumRows, (r) => r.metric_name))
			.toContain("process.runtime.nodejs.gc.count")

		// scopes every metric row to the org (maple_org_id drives OrgId)
		for (const row of [...rows.metricGaugeRows, ...rows.metricSumRows]) {
			expect.soft(row.resource_attributes.maple_org_id).toBe("org_test")
			expect.soft(["demo-api", "demo-worker"]).toContain(row.service_name)
		}

		// Two namespaces, so the namespace switcher and a role limited to one have something to tell apart.
		{
			// reports every service under one namespace, across traces, logs and metrics
			const seen = new Map<string, Set<string>>()
			for (const row of [
				...rows.traceRows,
				...rows.logRows,
				...rows.metricGaugeRows,
				...rows.metricSumRows,
			]) {
				const namespaces = seen.get(row.service_name) ?? new Set<string>()
				namespaces.add(String(row.resource_attributes["service.namespace"]))
				seen.set(row.service_name, namespaces)
			}
			const byService = Arr.map(
				Arr.fromIterable(seen),
				([service, namespaces]) => [service, [...namespaces]] as const,
			)
			expect
				.soft(
					Arr.every(byService, ([, namespaces]) => namespaces.length === 1 && namespaces[0] !== ""),
				)
				.toBe(true)
			expect.soft(new Set(Arr.flatMap(byService, ([, namespaces]) => namespaces)).size).toBe(2)
		}
		{
			// marks sums as cumulative monotonic counters with non-decreasing values per service
			const byService = new Map<string, number[]>()
			for (const row of rows.metricSumRows) {
				expect.soft(row.aggregation_temporality).toBe(2)
				expect.soft(row.is_monotonic).toBe(true)
				const list = byService.get(row.service_name) ?? []
				list.push(row.value)
				byService.set(row.service_name, list)
			}
			for (const [service, values] of byService) {
				Arr.forEach(Arr.zip(Arr.drop(values, 1), values), ([value, previous], i) =>
					expect.soft(value, `${service} gc.count at ${i + 1}`).toBeGreaterThanOrEqual(previous),
				)
			}
		}
		{
			// exports request durations as a cumulative histogram whose buckets add up to its count
			const rowsOf = (service: string) =>
				Arr.filter(rows.metricHistogramRows, (row) => row.service_name === service)
			for (const service of ["demo-api", "demo-worker"]) {
				const samples = rowsOf(service)
				expect.soft(samples.length).toBeGreaterThan(100)
				for (const [i, row] of samples.entries()) {
					expect.soft(row.resource_attributes.maple_org_id).toBe("org_test")
					expect.soft(row.aggregation_temporality).toBe(2)
					expect.soft(row.bucket_counts.length).toBe(row.explicit_bounds.length + 1)
					expect.soft(Arr.reduce(row.bucket_counts, 0, (a, b) => a + b)).toBe(row.count)
					expect.soft(row.count).toBeGreaterThanOrEqual(samples[i - 1]?.count ?? 0)
				}
				expect.soft(samples[samples.length - 1]?.count).toBeGreaterThan(1000)
			}
		}
	})

	it("exports query durations as a cumulative exponential histogram that lowers its scale partway", () => {
		for (const service of ["demo-api", "demo-worker"]) {
			const samples = Arr.filter(
				rows.metricExponentialHistogramRows,
				(row) => row.service_name === service,
			)
			expect.soft(samples.length).toBeGreaterThan(100)
			for (const [i, row] of samples.entries()) {
				const previous = samples[i - 1]
				expect.soft(row.resource_attributes.maple_org_id).toBe("org_test")
				expect.soft(row.aggregation_temporality).toBe(2)
				expect.soft(Arr.reduce(row.positive_bucket_counts, 0, (a, b) => a + b)).toBe(row.count)
				expect.soft(row.positive_bucket_counts.length).toBeLessThanOrEqual(40)
				expect.soft(row.count).toBeGreaterThanOrEqual(previous?.count ?? 0)
				// A running histogram only ever loses resolution.
				expect.soft(row.scale).toBeLessThanOrEqual(previous?.scale ?? row.scale)
				// Every recorded value lies inside the buckets the sample declares.
				if (row.min !== null && row.max !== null) {
					const width = 2 ** -row.scale
					expect.soft(row.min).toBeGreaterThan(2 ** (row.positive_offset * width))
					expect
						.soft(row.max)
						.toBeLessThanOrEqual(
							2 ** ((row.positive_offset + row.positive_bucket_counts.length) * width),
						)
				}
			}
			const half = Math.floor(samples.length / 2)
			expect
				.soft(samples[samples.length - 1]?.scale)
				.toBeLessThan(samples[half - 1]?.scale ?? Number.NaN)
		}

		// gives the running totals of one seed an instance of their own
		const instances = new Set(
			Arr.map(
				[...rows.metricSumRows, ...rows.metricHistogramRows, ...rows.metricExponentialHistogramRows],
				(row) => row.resource_attributes["service.instance.id"],
			),
		)
		expect.soft(instances.size).toBe(1)
		expect.soft([...instances][0]).toMatch(/^demo-[0-9a-f]+$/)

		// stamps timestamps inside the seeded window (ClickHouse DateTime64 format)
		const now = DateTime.nowUnsafe().epochMilliseconds
		const windowStart = now - 2 * 3600 * 1000 - 60_000
		for (const row of rows.metricGaugeRows.slice(0, 20)) {
			expect.soft(row.timestamp).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{3}$/)
			const ms =
				Option.getOrUndefined(DateTime.make(`${Str.replace(" ", "T")(row.timestamp)}Z`))
					?.epochMilliseconds ?? Number.NaN
			expect.soft(ms).toBeGreaterThanOrEqual(windowStart)
			expect.soft(ms).toBeLessThanOrEqual(now + 60_000)
		}
	})
})
