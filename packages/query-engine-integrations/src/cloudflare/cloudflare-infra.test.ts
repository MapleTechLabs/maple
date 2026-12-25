import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import {
	cloudflareZoneCountersSQL,
	cloudflareZoneLatencySQL,
	cloudflareZoneLatencyTimeseriesSQL,
} from "./cloudflare-infra"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-07-02 00:00:00.000",
	endTime: "2026-07-03 00:00:00.000",
}

const timeseriesParams = { ...baseParams, bucketSeconds: 300 }

describe("cloudflareZoneCountersSQL", () => {
	it("rolls up HTTP counters per zone with 5xx and served-by-cache breakdowns", () => {
		const { sql } = compileUnsafe(cloudflareZoneCountersSQL(), baseParams)
		expect(sql).toContain("FROM metrics_sum")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain(
			"MetricName IN ('cloudflare.http.requests', 'cloudflare.http.bytes', 'cloudflare.http.visits')",
		)
		expect(sql).toContain("http.status_class'] = '5xx'")
		expect(sql).toContain("cache.status'] IN ('hit', 'stale', 'revalidated', 'updating')")
		expect(sql).toContain("sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.bytes')")
		expect(sql).toContain("sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.visits')")
		// Worker analytics live in their own queries.
		expect(sql).not.toContain("cloudflare.worker")
		expect(sql).toContain("GROUP BY serviceName")
	})
})

describe("cloudflareZoneLatencySQL", () => {
	it("guards each percentile against empty-set NaN and reads all three quantiles", () => {
		const { sql } = compileUnsafe(cloudflareZoneLatencySQL(), baseParams)
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).toContain(
			"MetricName IN ('cloudflare.http.edge.ttfb', 'cloudflare.http.origin.duration')",
		)
		expect(sql).toContain("quantile'] = '0.5'")
		expect(sql).toContain("quantile'] = '0.95'")
		expect(sql).toContain("quantile'] = '0.99'")
		expect(sql).toContain("ifNull(ifNotFinite(avgIfOrNull(")
		expect(sql).not.toContain("cloudflare.worker")
		expect(sql).toContain("GROUP BY serviceName")
	})
})

const detailParams = { ...timeseriesParams, serviceName: "cloudflare/example.com" }

describe("cloudflareZoneLatencyTimeseriesSQL", () => {
	it("buckets NaN-guarded percentiles for one zone", () => {
		const { sql } = compileUnsafe(cloudflareZoneLatencyTimeseriesSQL(), detailParams)
		expect(sql).toContain("FROM metrics_gauge")
		expect(sql).toContain("ServiceName = 'cloudflare/example.com'")
		expect(sql).toContain("quantile'] = '0.95'")
		expect(sql).toContain("ifNull(ifNotFinite(avgIfOrNull(")
		expect(sql).toContain("GROUP BY bucket")
	})
})
