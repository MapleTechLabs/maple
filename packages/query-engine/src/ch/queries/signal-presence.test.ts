import { expect, it } from "vitest"
import { Array as Arr, String as Str } from "effect"
import { compileUnionUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { signalPresenceQuery } from "./signal-presence"
import { OrgId } from "@maple/domain"

const params = {
	orgId: OrgId.make("org_1"),
	// Deliberately sub-hour: `service_usage` is keyed on top-of-hour `Hour`, so
	// the branches must floor both bounds or a partial hour vanishes.
	startTime: "2024-01-01 00:23:00",
	endTime: "2024-01-02 11:47:00",
}

it("signalPresenceQuery", () => {
	{
		// reads the hourly usage rollup for traces, logs and metrics
		const { sql } = compileUnionUnsafe(signalPresenceQuery(), params)

		expect.soft(sql).toContain("FROM service_usage")
		expect.soft(sql).toContain("toStartOfHour(toDateTime('2024-01-01 00:23:00'))")
		expect.soft(sql).toContain("toStartOfHour(toDateTime('2024-01-02 11:47:00'))")
		expect.soft(sql).not.toContain("FROM traces")
		expect.soft(sql).not.toContain("FROM logs")
	}
	{
		// scopes every branch to the org
		const { sql } = compileUnionUnsafe(signalPresenceQuery(), params)
		const branches = Str.split("UNION ALL")(sql)

		expect.soft(branches).toHaveLength(5)
		for (const branch of branches) {
			expect.soft(branch).toContain("OrgId = 'org_1'")
		}
	}
	{
		// leaves excluded services out of the traces, logs and metrics branches only
		const { sql } = compileUnionUnsafe(
			signalPresenceQuery({ excludeServiceNames: ["maple-test"] }),
			params,
		)
		const branches = Str.split("UNION ALL")(sql)

		const excluding = Arr.filter(branches, Str.includes("ServiceName != 'maple-test'"))
		expect.soft(excluding).toHaveLength(3)
		for (const branch of excluding) expect.soft(branch).toContain("FROM service_usage")
		expect.soft(compileUnionUnsafe(signalPresenceQuery(), params).sql).not.toContain("ServiceName")
	}
	{
		// keeps every branch group-less, so an absent signal still returns a row
		// This is the whole zero-row guarantee: callers treat a missing signal as a
		// bug rather than as "no data". A GROUP BY anywhere would break it silently.
		const { sql } = compileUnionUnsafe(signalPresenceQuery(), params)

		expect.soft(sql).not.toContain("GROUP BY")
	}
})
