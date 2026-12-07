import { describe, expect, it } from "vitest"
import { findIngestPinnedTable } from "./datasource-routing"

describe("findIngestPinnedTable", () => {
	it("detects references to ingest-pinned tables in SQL", () => {
		expect(findIngestPinnedTable("SELECT * FROM audit_log WHERE OrgId = 'org_1'")).toBe("audit_log")
		expect(findIngestPinnedTable("SELECT * FROM profiles WHERE profiles.OrgId = 'org_1'")).toBe(
			"profiles",
		)
		expect(findIngestPinnedTable("SELECT count() FROM default.alert_checks WHERE OrgId = 'org_1'")).toBe(
			"alert_checks",
		)
		expect(findIngestPinnedTable("SELECT * FROM audit_trail_events LIMIT 10")).toBe("audit_trail_events")
		expect(findIngestPinnedTable("SELECT sum(Cost) FROM cost_daily GROUP BY OrgId")).toBe("cost_daily")
		expect(findIngestPinnedTable("SELECT * FROM search_console_daily LIMIT 5")).toBe(
			"search_console_daily",
		)
		expect(findIngestPinnedTable("SELECT * FROM `alert_checks` WHERE OrgId = 'org_1'")).toBe(
			"alert_checks",
		)
		expect(findIngestPinnedTable('SELECT * FROM "default"."profiles" WHERE OrgId = \'org_1\'')).toBe(
			"profiles",
		)
		expect(
			findIngestPinnedTable("SELECT count() AS \"users's total\" FROM audit_log WHERE OrgId = 'org_1'"),
		).toBe("audit_log")
		expect(findIngestPinnedTable("SELECT count() AS `a -- b` FROM profiles WHERE OrgId = 'org_1'")).toBe(
			"profiles",
		)
	})

	it("ignores ingest-pinned table names inside string literals", () => {
		expect(
			findIngestPinnedTable("SELECT * FROM logs WHERE OrgId = 'org_1' AND Body ILIKE '%audit_log%'"),
		).toBeUndefined()
		expect(
			findIngestPinnedTable("SELECT * FROM traces WHERE SpanName = 'profiles' AND ServiceName = 'api'"),
		).toBeUndefined()
	})

	it("ignores ingest-pinned table names inside SQL comments", () => {
		expect(
			findIngestPinnedTable("SELECT * FROM logs WHERE OrgId = 'org_1' -- audit_log\nLIMIT 10"),
		).toBeUndefined()
		expect(
			findIngestPinnedTable(
				"SELECT /* profiles cost_daily */ count() FROM traces WHERE OrgId = 'org_1'",
			),
		).toBeUndefined()
	})

	it("requires word boundaries so compound identifiers do not false-positive", () => {
		expect(findIngestPinnedTable("SELECT * FROM my_audit_log_v2 WHERE OrgId = 'org_1'")).toBeUndefined()
		expect(
			findIngestPinnedTable("SELECT user_profiles FROM traces WHERE OrgId = 'org_1'"),
		).toBeUndefined()
		expect(findIngestPinnedTable("SELECT cost_daily_total FROM metrics_gauge")).toBeUndefined()
	})

	it("does not flag BYO-materialized service map rollup tables", () => {
		expect(
			findIngestPinnedTable("SELECT * FROM service_map_edges_hourly WHERE OrgId = 'org_1'"),
		).toBeUndefined()
		expect(
			findIngestPinnedTable("SELECT * FROM service_address_resolutions_hourly WHERE OrgId = 'org_1'"),
		).toBeUndefined()
	})
})
