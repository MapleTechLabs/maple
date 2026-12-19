import { describe, expect, it } from "vitest"

import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { planetscaleBranchInfraTimeseriesSQL } from "./planetscale-infra"
import { OrgId } from "@maple/domain"

describe("planetscaleBranchInfraTimeseriesSQL", () => {
	it("scopes the same rollup to a single branch", () => {
		const { sql } = compileUnsafe(planetscaleBranchInfraTimeseriesSQL(), {
			orgId: OrgId.make("org_1"),
			startTime: "2026-07-02 00:00:00.000",
			endTime: "2026-07-03 00:00:00.000",
			bucketSeconds: 300,
			database: "main-db",
			branch: "pr-246",
		})
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'main-db'",
		)
		expect(sql).toContain(
			"coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) = 'pr-246'",
		)
		expect(sql).toContain("GROUP BY bucket")
		expect(sql).toContain("ORDER BY bucket ASC")
	})
})
