import { expect, it } from "vitest"
import { WarehouseConfigError, WarehouseSchemaDriftError } from "@maple/domain/http"

import {
	isMissingAwsMetricsHourly,
	isMissingGcpMetricsHourly,
	isMissingRequestRollup,
	isMissingServiceEndpointDetails,
	isMissingServiceMapDbEdgesMinutely,
	isMissingUserActivityHourly,
} from "./missing-table"

const drift = (message: string) =>
	new WarehouseSchemaDriftError({
		message,
		pipeName: "serviceApiTotals",
		clickhouseType: "UNKNOWN_IDENTIFIER",
	})

it("migration 0048 degrade detectors", () => {
	{
		// recognizes only a missing endpoint details table
		const missing = (table: string) =>
			new WarehouseConfigError({
				message: `Could not find table: ${table}`,
				pipeName: "serviceEndpointDetail",
				clickhouseType: "UNKNOWN_TABLE",
			})
		expect.soft(isMissingServiceEndpointDetails(missing("service_endpoint_details_hourly"))).toBe(true)
		expect.soft(isMissingServiceEndpointDetails(drift("service_endpoint_details_hourly"))).toBe(false)
	}
	{
		// falls back to raw DB edges only when the minute rollup itself is missing
		const missing = (table: string) =>
			new WarehouseConfigError({
				message: `Could not find table: ${table}`,
				pipeName: "serviceDbEdges",
				clickhouseType: "UNKNOWN_TABLE",
			})
		expect.soft(isMissingServiceMapDbEdgesMinutely(missing("service_map_db_edges_minutely"))).toBe(true)
		// The raw retry reads the hourly rollup too, so its absence must surface, not retry.
		expect.soft(isMissingServiceMapDbEdgesMinutely(missing("service_map_db_edges_hourly"))).toBe(false)
	}
	{
		// reads raw AWS points only when the AWS rollup itself is missing
		const missing = (table: string) =>
			new WarehouseConfigError({
				message: `Could not find table: ${table}`,
				pipeName: "awsInfraMetrics",
				clickhouseType: "UNKNOWN_TABLE",
			})
		expect.soft(isMissingAwsMetricsHourly(missing("aws_metrics_hourly"))).toBe(true)
		// The raw retry reads metrics_sum too, so its absence must surface, not retry.
		expect.soft(isMissingAwsMetricsHourly(missing("metrics_sum"))).toBe(false)
		expect.soft(isMissingAwsMetricsHourly(drift("aws_metrics_hourly"))).toBe(false)
		// The Google Cloud reads fall back the same way, each on its own rollup.
		expect.soft(isMissingGcpMetricsHourly(missing("gcp_metrics_hourly"))).toBe(true)
		expect.soft(isMissingGcpMetricsHourly(missing("aws_metrics_hourly"))).toBe(false)
		expect.soft(isMissingGcpMetricsHourly(missing("metrics_gauge"))).toBe(false)
		expect.soft(isMissingGcpMetricsHourly(drift("gcp_metrics_hourly"))).toBe(false)
	}
	{
		// degrades the users pages only when the user activity rollup itself is missing
		const missing = (table: string) =>
			new WarehouseConfigError({
				message: `Could not find table: ${table}`,
				pipeName: "usersList",
				clickhouseType: "UNKNOWN_TABLE",
			})
		expect.soft(isMissingUserActivityHourly(missing("user_activity_hourly"))).toBe(true)
		expect.soft(isMissingUserActivityHourly(missing("session_replays"))).toBe(false)
		expect.soft(isMissingUserActivityHourly(drift("user_activity_hourly"))).toBe(false)
	}
})

it("falls back to entry points only when a span-kind counter itself is missing", () => {
	const scope =
		"in scope SELECT sum(ServerSpanCount) * 2 > sum(ClassifiedSpanCount) FROM service_operations_hourly"
	expect
		.soft(isMissingRequestRollup(drift(`Unknown expression identifier \`ClassifiedSpanCount\` ${scope}`)))
		.toBe(true)
	expect
		.soft(isMissingRequestRollup(drift("Missing columns: 'ServerSpanCount' while processing query")))
		.toBe(true)
	// Other drift surfaces even though the echoed query names both counters.
	expect
		.soft(isMissingRequestRollup(drift(`Unknown expression identifier \`DurationQuantiles\` ${scope}`)))
		.toBe(false)
})
