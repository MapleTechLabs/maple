import { expect, it } from "vitest"
import { DateTime, Effect } from "effect"
import { compileUnsafe, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import { dailyProductEventCountQuery, dailySessionCountQuery, dailySignalVolumeQuery } from "./billing-usage"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_123"),
	startTime: "2026-07-01 00:00:00",
	endTime: "2026-07-31 23:59:59",
}

const decodeRows = <T>(compiled: CompiledQuery<T>, rows: ReadonlyArray<Record<string, unknown>>) =>
	Effect.runSync(compiled.decodeRows(rows))

it("dailySignalVolumeQuery", () => {
	{
		// buckets the hourly usage MV into UTC days, scoped to one org
		const { sql } = compileUnsafe(dailySignalVolumeQuery(), params)

		expect.soft(sql).toContain("FROM service_usage")
		expect.soft(sql).toContain("OrgId = 'org_123'")
		expect.soft(sql).toContain("toStartOfInterval(service_usage.Hour, INTERVAL 86400 SECOND) AS day")
		expect.soft(sql).toContain("GROUP BY day")
		expect.soft(sql).toContain("ORDER BY day ASC")
	}
	{
		// snaps both bounds to the hour, because the MV is keyed on top-of-hour
		const { sql } = compileUnsafe(dailySignalVolumeQuery(), params)

		// Without the snap, an end bound of 23:59:59 excludes the final hour of
		// the cycle and the last day of the chart reads low.
		expect.soft(sql).toContain("Hour >= toStartOfHour(toDateTime('2026-07-01 00:00:00'))")
		expect.soft(sql).toContain("Hour <= toStartOfHour(toDateTime('2026-07-31 23:59:59'))")
	}
	{
		// sums all four metric-type columns into the one billed metrics feature
		const { sql } = compileUnsafe(dailySignalVolumeQuery(), params)

		expect.soft(sql).toContain("sum(service_usage.LogSizeBytes) AS logBytes")
		expect.soft(sql).toContain("sum(service_usage.TraceSizeBytes) AS traceBytes")
		expect.soft(sql).toContain("sum(service_usage.SumMetricSizeBytes)")
		expect.soft(sql).toContain("sum(service_usage.GaugeMetricSizeBytes)")
		expect.soft(sql).toContain("sum(service_usage.HistogramMetricSizeBytes)")
		expect.soft(sql).toContain("sum(service_usage.ExpHistogramMetricSizeBytes)")
	}
	{
		// decodes UInt64 byte sums that arrive as strings on BYO-ClickHouse
		const compiled = compileUnsafe(dailySignalVolumeQuery(), params)

		const [row] = decodeRows(compiled, [
			{
				day: "2026-07-01 00:00:00",
				logBytes: "13421772800",
				traceBytes: "4294967296",
				metricBytes: "1073741824",
				profileBytes: "536870912",
			},
		])

		expect.soft(compiled.rowSchemaSource).toBe("derived")
		expect.soft(row).toEqual({
			day: DateTime.makeUnsafe("2026-07-01T00:00:00Z"),
			logBytes: 13_421_772_800,
			traceBytes: 4_294_967_296,
			metricBytes: 1_073_741_824,
			profileBytes: 536_870_912,
		})
	}
	{
		// sums the profile bytes the profiles view writes into service_usage
		const { sql } = compileUnsafe(dailySignalVolumeQuery(), params)

		expect.soft(sql).toContain("sum(service_usage.ProfileSizeBytes) AS profileBytes")
	}
	{
		// reads 0 profile bytes without naming the profile columns, for a cluster that predates them
		const compiled = compileUnsafe(dailySignalVolumeQuery({ profiles: false }), params)

		expect.soft(compiled.sql).not.toContain("ProfileSizeBytes")
		expect.soft(compiled.sql).toContain("OrgId = 'org_123'")
		const [row] = decodeRows(compiled, [
			{ day: "2026-07-01 00:00:00", logBytes: "1", traceBytes: "2", metricBytes: "3", profileBytes: 0 },
		])
		expect.soft(row?.profileBytes).toBe(0)
	}
})

it("dailySessionCountQuery", () => {
	{
		// counts sessions per UTC day from the replay table, scoped to one org
		const { sql } = compileUnsafe(dailySessionCountQuery(), params)

		expect.soft(sql).toContain("FROM session_replays")
		expect.soft(sql).toContain("OrgId = 'org_123'")
		expect
			.soft(sql)
			.toContain("toStartOfInterval(session_replays.StartTime, INTERVAL 86400 SECOND) AS day")
		expect.soft(sql).toContain("uniqExact(session_replays.SessionId) AS sessions")
		expect.soft(sql).not.toContain("count()")
		expect.soft(sql).toContain("GROUP BY day")
	}
	{
		// filters on StartTime so the partition key prunes
		const { sql } = compileUnsafe(dailySessionCountQuery(), params)

		expect.soft(sql).toContain("StartTime >= toDateTime('2026-07-01 00:00:00')")
		expect.soft(sql).toContain("StartTime <= toDateTime('2026-07-31 23:59:59')")
	}
	{
		// decodes a string session count
		const compiled = compileUnsafe(dailySessionCountQuery(), params)

		const [row] = decodeRows(compiled, [{ day: "2026-07-01 00:00:00.000000000", sessions: "1284" }])

		expect.soft(row).toEqual({ day: DateTime.makeUnsafe("2026-07-01T00:00:00Z"), sessions: 1284 })
	}
})

it("dailyProductEventCountQuery", () => {
	// counts billable product events per UTC day, excluding page views
	const { sql } = compileUnsafe(dailyProductEventCountQuery(), params)

	expect.soft(sql).toContain("FROM product_events")
	expect.soft(sql).toContain("OrgId = 'org_123'")
	expect.soft(sql).toContain("toStartOfInterval(product_events.Timestamp, INTERVAL 86400 SECOND) AS day")
	expect.soft(sql).toContain("count() AS events")
	expect.soft(sql).toContain("Kind != 'navigation'")
	expect.soft(sql).toContain("Timestamp >= toDateTime('2026-07-01 00:00:00')")
	expect.soft(sql).toContain("GROUP BY day")

	// decodes a string event count
	const compiled = compileUnsafe(dailyProductEventCountQuery(), params)

	const [row] = decodeRows(compiled, [{ day: "2026-07-01 00:00:00.000000000", events: "40120" }])

	expect.soft(row).toEqual({ day: DateTime.makeUnsafe("2026-07-01T00:00:00Z"), events: 40120 })
})
