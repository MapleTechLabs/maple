import { describe, expect, it } from "vitest"
import { Effect } from "effect"
import { compileUnsafe, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import {
	cloudflareDurableObjectCountersSQL,
	cloudflareQueueGaugesSQL,
	cloudflareZoneDnsBreakdownSQL,
	cloudflareZoneDnsTimeseriesSQL,
	cloudflareZoneFirewallTimeseriesSQL,
	cloudflareZoneFirewallTopSQL,
} from "./cloudflare-infra-extended"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-07-02 00:00:00.000",
	endTime: "2026-07-03 00:00:00.000",
}

const zoneParams = { ...baseParams, serviceName: "cloudflare/example.com" }
const zoneTimeseriesParams = { ...zoneParams, bucketSeconds: 300 }

describe("cloudflareQueueGaugesSQL", () => {
	it("rolls up backlog/concurrency gauges per queue pseudo-service with NaN guards", () => {
		const { sql } = compileUnsafe(cloudflareQueueGaugesSQL(), baseParams)
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).toContain(
			"MetricName IN ('cloudflare.queue.backlog.messages', 'cloudflare.queue.backlog.bytes', 'cloudflare.queue.consumer.concurrency')",
		)
		expect(sql).toContain(
			"maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'cloudflare.queue.backlog.messages')",
		)
		// avgIf over an empty set is NaN → must be guarded.
		expect(sql).toContain("ifNull(ifNotFinite(avgIfOrNull(")
		expect(sql).toContain("GROUP BY serviceName")
	})
})

// CHNumber coercion — a BYO-ClickHouse org reads its OWN ClickHouse, whose
// `FORMAT JSON` serializes UInt64/Int64 aggregates (sum/count/max/…) as JSON
// STRINGS, while managed Tinybird returns them as numbers. Every numeric output
// column here is `CHNumber` (Finite | FiniteFromString), so `decodeRows` must
// coerce those strings back to numbers; without that coercion a BYO-CH org gets
// a bare 500. The row schema is derived from the SELECT's own column types, so
// these tests drive each query through the exact `compileUnsafe(...).decodeRows`
// path the query-engine handlers use, feeding string-encoded rows (the BYO-CH
// shape).
describe("CHNumber row-schema coercion (BYO-CH string-encoded aggregates)", () => {
	const decodeFirst = <O>(compiled: CompiledQuery<O>, row: Record<string, unknown>): O => {
		const [decoded] = Effect.runSync(compiled.decodeRows([row]))
		if (decoded === undefined) throw new Error("expected a decoded row")
		return decoded
	}

	it("cloudflareZoneFirewallTimeseriesSQL coerces string events", () => {
		{
			const compiled = compileUnsafe(cloudflareZoneFirewallTimeseriesSQL(), zoneTimeseriesParams)
			expect
				.soft(
					decodeFirst(compiled, {
						bucket: "2026-07-02T00:00:00.000Z",
						action: "block",
						events: "1234",
					}),
				)
				.toEqual({ bucket: "2026-07-02T00:00:00.000Z", action: "block", events: 1234 })
		}
		{
			// cloudflareZoneFirewallTopSQL coerces string events
			const compiled = compileUnsafe(cloudflareZoneFirewallTopSQL(), zoneParams)
			expect
				.soft(
					decodeFirst(compiled, {
						source: "waf",
						action: "managed_challenge",
						ruleId: "rule-1",
						host: "app.example.com",
						events: "777",
					}),
				)
				.toEqual({
					source: "waf",
					action: "managed_challenge",
					ruleId: "rule-1",
					host: "app.example.com",
					events: 777,
				})
		}
		{
			// cloudflareZoneDnsTimeseriesSQL coerces string queries
			const compiled = compileUnsafe(cloudflareZoneDnsTimeseriesSQL(), zoneTimeseriesParams)
			expect
				.soft(
					decodeFirst(compiled, {
						bucket: "2026-07-02T00:00:00.000Z",
						responseCode: "NOERROR",
						queries: "654321",
					}),
				)
				.toEqual({ bucket: "2026-07-02T00:00:00.000Z", responseCode: "NOERROR", queries: 654321 })
		}
		{
			// cloudflareZoneDnsBreakdownSQL coerces string queries and nxdomain
			const compiled = compileUnsafe(cloudflareZoneDnsBreakdownSQL(), zoneParams)
			expect
				.soft(
					decodeFirst(compiled, {
						queryName: "example.com",
						queries: "1000",
						nxdomain: "3",
					}),
				)
				.toEqual({ queryName: "example.com", queries: 1000, nxdomain: 3 })
		}
		{
			// still accepts managed-Tinybird numeric aggregates (the union's other branch)
			const compiled = compileUnsafe(cloudflareDurableObjectCountersSQL(), baseParams)
			expect
				.soft(
					decodeFirst(compiled, {
						serviceName: "cloudflare-worker/do-worker",
						accountId: "acct-1",
						requests: 50000,
						errors: 12,
					}),
				)
				.toEqual({
					serviceName: "cloudflare-worker/do-worker",
					accountId: "acct-1",
					requests: 50000,
					errors: 12,
				})
		}
	})
})
