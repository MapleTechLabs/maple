import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { tracesTimeseriesQuery } from "./traces"
import { logsTimeseriesQuery } from "./logs"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
	bucketSeconds: 3600,
}

describe("series cap (finalizeTimeseries)", () => {
	it("traces", () => {
		{
			// does NOT wrap the query when seriesLimit is unset
			const q = tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				groupBy: ["service"],
				bucketSeconds: 3600,
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).not.toContain("__series_base")
		}
		{
			// does NOT wrap the query when there is no real group-by
			const q = tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				groupBy: ["none"],
				bucketSeconds: 3600,
				seriesLimit: 5,
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).not.toContain("__series_base")
		}
		{
			// ranks each group once with a top-N window when seriesLimit is set on a group-by
			const q = tracesTimeseriesQuery({
				metric: "count",
				needsSampling: false,
				groupBy: ["service"],
				bucketSeconds: 3600,
				seriesLimit: 5,
			})
			const { sql } = compileUnsafe(q, baseParams)
			// One base scan, with a deterministic rank shared by every bucket in a group.
			expect.soft(sql).not.toContain("WITH __series_base AS")
			expect.soft(sql).toContain("max(count) OVER (PARTITION BY groupName)")
			expect.soft(sql).toContain("ORDER BY __series_peak DESC, groupName ASC")
			expect.soft(sql).toContain("__series_rank <= 5")
			expect.soft(sql).toContain("dense_rank() OVER (")
			// Parameters in the nested query must resolve at the outer compile.
			expect.soft(sql).not.toContain("__PARAM_")
		}
	})

	it("ranks only buckets that start before the end, sub-second ends included", () => {
		const q = tracesTimeseriesQuery({
			metric: "count",
			needsSampling: false,
			groupBy: ["service"],
			bucketSeconds: 3600,
			seriesLimit: 1,
		})
		const { sql } = compileUnsafe(q, { ...baseParams, endTime: "2024-01-02 00:00:00.500" })
		// Between the base scan and the peaks, so the ranking never sees the end point.
		expect(sql).toMatch(
			/\) AS __series_base[\s\S]*bucket < toDateTime64\('2024-01-02 00:00:00\.500', 9\)[\s\S]*\) AS __series_peaks/,
		)
	})

	it("logs", () => {
		{
			// does NOT wrap the query when seriesLimit is unset
			const q = logsTimeseriesQuery({
				groupBy: ["service"],
				bucketSeconds: 3600,
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).not.toContain("__series_base")
		}
		{
			// ranks each group once with a top-N window when seriesLimit is set on a group-by
			const q = logsTimeseriesQuery({
				groupBy: ["service"],
				bucketSeconds: 3600,
				seriesLimit: 3,
			})
			const { sql } = compileUnsafe(q, baseParams)
			expect.soft(sql).not.toContain("WITH __series_base AS")
			expect.soft(sql).toContain("max(count) OVER (PARTITION BY groupName)")
			expect.soft(sql).toContain("__series_rank <= 3")
			expect.soft(sql).toContain("dense_rank() OVER (")
			expect.soft(sql).not.toContain("__PARAM_")
		}
	})
})
