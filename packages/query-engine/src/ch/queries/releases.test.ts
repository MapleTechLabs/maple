import { expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { releasesListQuery, serviceVersionsQuery } from "./releases"
import { String as Str } from "effect"
import { OrgId } from "@maple/domain"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

it("releasesListQuery", () => {
	{
		// groups the service-window splice by service, environment and commit
		const { sql } = compileUnsafe(
			releasesListQuery({ environments: ["production"], serviceNames: ["api", "web"] }),
			baseParams,
		)
		expect.soft(sql).toContain("FROM service_overview_spans")
		expect.soft(sql).toContain("FROM service_overview_hourly")
		expect.soft(sql).toContain("OrgId = 'org_1'")
		expect.soft(sql).toContain("DeploymentEnv IN ('production')")
		expect.soft(sql).toContain("bServiceName IN ('api', 'web')")
		expect.soft(sql).toContain("bCommitSha NOT IN ('', 'unknown', 'N/A')")
		expect.soft(sql).toContain("GROUP BY serviceName, environment, commitSha")
		expect.soft(sql).toContain("quantilesTDigestMerge(0.5, 0.95, 0.99)(bDurationQuantiles)")
		expect.soft(sql).toContain("ORDER BY firstSeen DESC, spanCount DESC")
		expect.soft(sql).toContain("LIMIT 500")
	}
	{
		// scopes to one service
		const { sql } = compileUnsafe(releasesListQuery({ serviceName: "api", limit: 50 }), baseParams)
		expect.soft(sql).toContain("ServiceName = 'api'")
		expect.soft(sql).toContain("LIMIT 50")
	}
})

it("serviceVersionsQuery", () => {
	{
		// probes only hours missing revisions for the since_deploy service and environment
		const { sql } = compileUnsafe(
			serviceVersionsQuery({ serviceName: "api", minutePrecision: false, environments: ["prod"] }),
			{ ...baseParams, startTime: "2026-01-02 10:17:00", endTime: "2026-01-16 10:17:00" },
		)
		const [, lookup] = Str.split(sql, "toStartOfHour(toStartOfFiveMinutes(traces.Timestamp)) IN (SELECT")
		expect.soft(lookup).toContain("service_overview_hourly.Hour AS hour")
		expect.soft(lookup).toContain("service_overview_hourly.OrgId = 'org_1'")
		expect.soft(lookup).toContain("service_overview_hourly.ServiceName = 'api'")
		expect.soft(lookup).toContain("service_overview_hourly.DeploymentEnv IN ('prod')")
		expect.soft(lookup).toContain("service_overview_hourly.CommitSha IN ('', 'unknown', 'N/A')")
		expect.soft(lookup).toContain("Hour >= toStartOfHour(toDateTime('2026-01-02 10:17:00'))")
		expect.soft(lookup).toContain("Hour <= toStartOfHour(toDateTime('2026-01-16 10:17:00'))")
	}
	{
		// limits the raw version lookup to services with missing revisions across both partial hours
		const { sql } = compileUnsafe(
			serviceVersionsQuery({ minutePrecision: true, environments: ["prod"] }),
			{ ...baseParams, startTime: "2026-01-02 10:17:00", endTime: "2026-01-02 12:05:00" },
		)
		expect.soft(sql).toContain("traces.ServiceName IN (SELECT")
		expect.soft(sql).toContain("service_overview_hourly.OrgId = 'org_1'")
		expect.soft(sql).toContain("service_overview_hourly.DeploymentEnv IN ('prod')")
		expect.soft(sql).toContain("service_overview_hourly.CommitSha IN ('', 'unknown', 'N/A')")
		expect.soft(sql).toContain("Hour >= toStartOfHour(toDateTime('2026-01-02 10:17:00'))")
		expect.soft(sql).toContain("Hour <= toStartOfHour(toDateTime('2026-01-02 12:05:00'))")
		expect.soft(sql).toContain("has(mapKeys(traces.ResourceAttributes), 'service.version')")
		expect
			.soft(sql)
			.toContain("traces.ResourceAttributes['vcs.ref.head.revision'] IN ('', 'unknown', 'N/A')")
	}
})
