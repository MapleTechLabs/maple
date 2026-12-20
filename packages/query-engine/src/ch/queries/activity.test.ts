import { expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { activeOrgsByErrorEventsQuery, activeOrgsByLogsQuery, activeOrgsByTracesQuery } from "./activity"

const params = { startTime: "2026-06-22 05:00:00" }

it("active-org discovery queries", () => {
	{
		// error-events query is declared cross-tenant and groups by org
		const { sql, tenantScope } = compileUnsafe(activeOrgsByErrorEventsQuery(), params)
		// The minute rollup the detector scans, not one row per error event.
		expect.soft(sql).toContain("FROM error_fingerprints_minutely")
		expect.soft(sql).toContain("OrgId AS orgId")
		expect.soft(sql).toContain("Minute >= toStartOfMinute(toDateTime(")
		expect.soft(sql).toContain("GROUP BY orgId")
		// Cross-org: must NOT pin to a single org.
		expect.soft(sql).not.toContain("OrgId =")
		// Deliberately cross-org: the executor refuses these on the ordinary read
		// path, so they must go through `crossOrgQuery`.
		expect.soft(tenantScope).toBe("cross-tenant")
	}
	{
		// traces query scans the hourly MV by Hour
		const { sql, tenantScope } = compileUnsafe(activeOrgsByTracesQuery(), params)
		expect.soft(sql).toContain("FROM traces_aggregates_hourly")
		expect.soft(sql).toContain("Hour >= '2026-06-22 05:00:00'")
		expect.soft(sql).toContain("GROUP BY orgId")
		expect.soft(sql).not.toContain("OrgId =")
		expect.soft(tenantScope).toBe("cross-tenant")
	}
	{
		// logs query scans the hourly MV by Hour
		const { sql, tenantScope } = compileUnsafe(activeOrgsByLogsQuery(), params)
		expect.soft(sql).toContain("FROM logs_aggregates_hourly")
		expect.soft(sql).toContain("Hour >= '2026-06-22 05:00:00'")
		expect.soft(sql).toContain("GROUP BY orgId")
		expect.soft(sql).not.toContain("OrgId =")
		expect.soft(tenantScope).toBe("cross-tenant")
	}
})
