import { describe, expect, it } from "vitest"

import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { planetscaleBranchStorageSQL, planetscaleStorageSQL } from "./planetscale-map"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-07-02 00:00:00.000",
	endTime: "2026-07-03 00:00:00.000",
}

describe("planetscaleStorageSQL", () => {
	it("scopes to the org", () => {
		const { sql } = compileUnsafe(planetscaleStorageSQL(), params)
		expect(sql).toContain("OrgId = 'org_1'")
	})
})

describe("planetscaleBranchStorageSQL", () => {
	it("filters to one database and keeps the raw byte counts", () => {
		const { sql } = compileUnsafe(planetscaleBranchStorageSQL(), { ...params, database: "maple" })
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'maple'",
		)
		expect(sql).toContain("GROUP BY database, branch")
	})
})
