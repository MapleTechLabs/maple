import { describe, expect, it } from "@effect/vitest"
import { String as Str } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { profileSampleTypesQuery, profileStacksQuery } from "./profiles"

// What the queries return is exercised against real rows through Maple Local's embedded
// ClickHouse; these pin the scoping every read depends on.

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-11-15 00:00:00",
	endTime: "2026-11-15 12:00:00",
	serviceName: "checkout",
	sampleType: "cpu",
	sampleUnit: "nanoseconds",
	traceId: "0af7651916cd43dd8448eb211c80319c",
	bucketSeconds: 60,
}

const oneLine = (sql: string): string => Str.replace(/\s+/g, " ")(sql)

const compiled = {
	stacks: (opts: Parameters<typeof profileStacksQuery>[0]) =>
		oneLine(compileUnsafe(profileStacksQuery(opts), params).sql),
	types: (opts: Parameters<typeof profileSampleTypesQuery>[0]) =>
		oneLine(compileUnsafe(profileSampleTypesQuery(opts), params).sql),
}

describe("profile queries", () => {
	it.each([
		["stacks", compiled.stacks({ service: true })],
		["sample types", compiled.types({ service: true })],
	])("%s read only the caller's org, service and window", (_name, sql) => {
		expect(sql).toContain("profiles.OrgId = 'org_1'")
		expect(sql).toContain("profiles.ServiceName = 'checkout'")
		expect(sql).toContain("profiles.Timestamp >= '2026-11-15 00:00:00'")
		expect(sql).toContain("profiles.Timestamp <= '2026-11-15 12:00:00'")
	})

	it("scopes a span read to the trace and the listed spans, escaping the ids", () => {
		{
			const sql = compiled.stacks({ trace: true, spanIds: ["b7ad6b7169203331", "it's"] })
			expect.soft(sql).toContain("profiles.TraceId = '0af7651916cd43dd8448eb211c80319c'")
			expect.soft(sql).toContain("'b7ad6b7169203331'")
			expect.soft(sql).toContain("'it\\'s'")
			expect.soft(sql).not.toContain("ServiceName =")
		}
		{
			// matches nothing for an empty span list instead of compiling `IN ()`
			const sql = compiled.types({ trace: true, spanIds: [] })
			expect.soft(sql).toContain("1 = 0")
			expect.soft(sql).not.toContain("IN ()")
		}
	})
})
