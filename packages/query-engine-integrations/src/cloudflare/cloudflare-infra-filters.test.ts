import { expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"

import { cloudflareZoneBreakdownTotalsSQL } from "./cloudflare-infra-breakdowns"

import { CF_METRIC, cloudflareIgnoredFilters, cloudflareIgnoredFiltersFor } from "./cloudflare-infra-filters"
import { OrgId } from "@maple/domain"

const zoneParams = {
	orgId: OrgId.make("org_1"),
	serviceName: "cloudflare/example.com",
	startTime: "2026-07-02 00:00:00.000",
	endTime: "2026-07-03 00:00:00.000",
}

it("cloudflareFilterConditions", () => {
	{
		// compiles pathContains to a case-insensitive substring match
		const { sql } = compileUnsafe(
			cloudflareZoneBreakdownTotalsSQL("path", { pathContains: "/api" }),
			zoneParams,
		)
		expect.soft(sql).toContain("positionCaseInsensitive(")
		expect.soft(sql).toContain("'/api'")
	}
	{
		// escapes quotes in filter values so a value cannot terminate its literal
		const { sql } = compileUnsafe(
			cloudflareZoneBreakdownTotalsSQL("path", { paths: ["/a'; DROP TABLE metrics_sum; --"] }),
			zoneParams,
		)
		expect.soft(sql).toContain("IN ('/a\\'\\x3B DROP TABLE metrics_sum\\x3B --')")
		// The raw (unescaped) quote never reaches the SQL.
		expect.soft(sql).not.toContain("('/a';")
	}
})

it("cloudflareIgnoredFilters", () => {
	// ignores nothing when every requested key is applicable
	expect.soft(cloudflareIgnoredFilters({ hosts: ["h"] }, ["host"])).toEqual([])

	// unions applicability across every family a panel reads
	// The latency panel reads only quantile gauges, so every dimension filter is inapplicable.
	expect
		.soft(
			cloudflareIgnoredFiltersFor({ hosts: ["h"], countries: ["DE"] }, [
				CF_METRIC.edgeTtfb,
				CF_METRIC.originDuration,
			]),
		)
		.toEqual(["host", "country"])
	// The status chart reads the main cube, which does carry hosts.
	expect
		.soft(cloudflareIgnoredFiltersFor({ hosts: ["h"], countries: ["DE"] }, [CF_METRIC.requests]))
		.toEqual(["country"])
})
