import { expect, it } from "vitest"
import { compileUnionUnsafe, compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { String as Str } from "effect"
import { OrgId } from "@maple/domain"
import {
	migrationArrivedQuery,
	migrationFirstLiveQuery,
	migrationImportedCountQuery,
	migrationKnownDaysQuery,
	migrationMetricDaysQuery,
} from "./migration-live"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-12-10 10:23:00",
	endTime: "2026-12-10 12:47:00",
}

it("asks the hourly rollup which services arrived", () => {
	const { sql } = compileUnsafe(migrationArrivedQuery(["api", "it's"]), params)
	expect(sql).toContain("FROM service_usage")
	expect(sql).toContain("OrgId = 'org_1'")
	expect(sql).toContain("ServiceName IN ('api', 'it\\'s')")
	expect(sql).toContain("toStartOfHour(toDateTime('2026-12-10 10:23:00'))")
})

it("leaves imported rows out of every branch and bounds each by org and time", () => {
	const { sql } = compileUnionUnsafe(migrationFirstLiveQuery(["api"]), params)
	const branches = Str.split("UNION ALL")(sql)
	expect(branches).toHaveLength(6)
	for (const branch of branches) {
		expect.soft(branch).toContain("OrgId = 'org_1'")
		expect.soft(branch).toContain("ServiceName IN ('api')")
		expect.soft(branch).toContain("ResourceAttributes['maple.migration.id'] = ''")
		expect.soft(branch).toContain("2026-12-10 10:23:00")
	}
})

it("counts the rows of one migration per tool and day, up to the end", () => {
	for (const signal of ["logs", "traces", "metrics", "events"] as const) {
		const { sql } = compileUnionUnsafe(migrationImportedCountQuery(signal), {
			...params,
			migrationId: "11111111-1111-4111-8111-111111111111",
		})
		const branches = Str.split("UNION ALL")(sql)
		expect(branches).toHaveLength(signal === "metrics" ? 2 : 1)
		for (const branch of branches) {
			expect.soft(branch).toContain("OrgId = 'org_1'")
			expect.soft(branch).toContain("['maple.migration.id'] = '11111111-1111-4111-8111-111111111111'")
			expect.soft(branch).toContain("['maple.migration.tool']")
			expect.soft(branch).toMatch(/< [^\n]*2026-12-10 12:47:00/)
		}
	}
})

it("reads the days Maple has from the hourly rollups, and raw points for metrics", () => {
	const sqlOf = (signal: "logs" | "traces" | "metrics") =>
		compileUnionUnsafe(migrationKnownDaysQuery(signal, ["api"]), params).sql
	expect(sqlOf("logs")).toContain("FROM logs_aggregates_hourly")
	expect(sqlOf("traces")).toContain("FROM traces_aggregates_hourly")
	const branches = Str.split("UNION ALL")(sqlOf("metrics"))
	expect(branches).toHaveLength(4)
	for (const branch of [...branches, sqlOf("logs"), sqlOf("traces")]) {
		expect.soft(branch).toContain("OrgId = 'org_1'")
		expect.soft(branch).toContain("ServiceName IN ('api')")
		expect.soft(branch).toContain("2026-12-10 10:23:00")
	}
	expect(compileUnsafe(migrationMetricDaysQuery(["api"]), params).sql).toContain("FROM service_usage")
})
