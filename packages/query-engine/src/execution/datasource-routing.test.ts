import { expect, it } from "vitest"
import { findIngestPinnedTable } from "./datasource-routing"

it("findIngestPinnedTable", () => {
	// detects references to ingest-pinned tables in SQL
	expect.soft(findIngestPinnedTable("SELECT * FROM audit_log WHERE OrgId = 'org_1'")).toBe("audit_log")
	expect
		.soft(findIngestPinnedTable("SELECT * FROM profiles WHERE profiles.OrgId = 'org_1'"))
		.toBe("profiles")
	expect
		.soft(findIngestPinnedTable("SELECT count() FROM default.alert_checks WHERE OrgId = 'org_1'"))
		.toBe("alert_checks")
	expect.soft(findIngestPinnedTable("SELECT * FROM audit_trail_events LIMIT 10")).toBe("audit_trail_events")
	expect.soft(findIngestPinnedTable("SELECT sum(Cost) FROM cost_daily GROUP BY OrgId")).toBe("cost_daily")
	expect
		.soft(findIngestPinnedTable("SELECT * FROM search_console_daily LIMIT 5"))
		.toBe("search_console_daily")
	expect
		.soft(findIngestPinnedTable("SELECT * FROM `alert_checks` WHERE OrgId = 'org_1'"))
		.toBe("alert_checks")
	expect
		.soft(findIngestPinnedTable('SELECT * FROM "default"."profiles" WHERE OrgId = \'org_1\''))
		.toBe("profiles")
	expect
		.soft(
			findIngestPinnedTable("SELECT count() AS \"users's total\" FROM audit_log WHERE OrgId = 'org_1'"),
		)
		.toBe("audit_log")
	expect
		.soft(findIngestPinnedTable("SELECT count() AS `a -- b` FROM profiles WHERE OrgId = 'org_1'"))
		.toBe("profiles")

	// ignores ingest-pinned table names inside SQL comments
	expect
		.soft(findIngestPinnedTable("SELECT * FROM logs WHERE OrgId = 'org_1' -- audit_log\nLIMIT 10"))
		.toBeUndefined()
	expect
		.soft(
			findIngestPinnedTable(
				"SELECT /* profiles cost_daily */ count() FROM traces WHERE OrgId = 'org_1'",
			),
		)
		.toBeUndefined()

	// requires word boundaries so compound identifiers do not false-positive
	expect.soft(findIngestPinnedTable("SELECT * FROM my_audit_log_v2 WHERE OrgId = 'org_1'")).toBeUndefined()
	expect
		.soft(findIngestPinnedTable("SELECT user_profiles FROM traces WHERE OrgId = 'org_1'"))
		.toBeUndefined()
	expect.soft(findIngestPinnedTable("SELECT cost_daily_total FROM metrics_gauge")).toBeUndefined()
})
