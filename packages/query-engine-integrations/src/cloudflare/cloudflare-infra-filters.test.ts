import { describe, expect, it } from "vitest"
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

describe("cloudflareFilterConditions", () => {
	it("compiles pathContains to a case-insensitive substring match", () => {
		const { sql } = compileUnsafe(
			cloudflareZoneBreakdownTotalsSQL("path", { pathContains: "/api" }),
			zoneParams,
		)
		expect(sql).toContain("positionCaseInsensitive(")
		expect(sql).toContain("'/api'")
	})

	it("escapes quotes in filter values so a value cannot terminate its literal", () => {
		const { sql } = compileUnsafe(
			cloudflareZoneBreakdownTotalsSQL("path", { paths: ["/a'; DROP TABLE metrics_sum; --"] }),
			zoneParams,
		)
		expect(sql).toContain("IN ('/a\\'\\x3B DROP TABLE metrics_sum\\x3B --')")
		// The raw (unescaped) quote never reaches the SQL.
		expect(sql).not.toContain("('/a';")
	})
})

describe("cloudflareIgnoredFilters", () => {
	it("ignores nothing when every requested key is applicable", () => {
		expect(cloudflareIgnoredFilters({ hosts: ["h"] }, ["host"])).toEqual([])
	})

	it("unions applicability across every family a panel reads", () => {
		// The latency panel reads only quantile gauges, so every dimension filter is inapplicable.
		expect(
			cloudflareIgnoredFiltersFor({ hosts: ["h"], countries: ["DE"] }, [
				CF_METRIC.edgeTtfb,
				CF_METRIC.originDuration,
			]),
		).toEqual(["host", "country"])
		// The status chart reads the main cube, which does carry hosts.
		expect(
			cloudflareIgnoredFiltersFor({ hosts: ["h"], countries: ["DE"] }, [CF_METRIC.requests]),
		).toEqual(["country"])
	})
})
