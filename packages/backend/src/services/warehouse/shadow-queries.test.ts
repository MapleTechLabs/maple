import { describe, expect, it } from "vitest"
import { Effect, String as Str } from "effect"
import { OrgId, UserId } from "@maple/domain/http"
import { systemTenant } from "../auth/system-tenant"
import { WarehouseResponseLimitError } from "@maple/query-engine/execution"
import { AuditLogService } from "../audit/AuditLogService"
import { makeWarehouseServiceStub } from "../../testing/warehouse-test-support"
import { compileShadow, makeShadowRead } from "./shadow-queries"

const input = {
	tenant: systemTenant(OrgId.make("org_shadow"), UserId.make("system-smart-alerts")),
	startTime: "2026-01-01 10:00:00",
	endTime: "2026-01-01 10:03:00",
}
const queries = compileShadow(input)
describe("shadow aggregate contract", () => {
	for (const kind of ["traces", "context"] as const) {
		it("bounds " + kind + " before decoding and propagates oversized responses", async () => {
			const limit = new WarehouseResponseLimitError({ kind: "bytes", message: "response too large" })
			const read = makeShadowRead(
				makeWarehouseServiceStub({
					compiledQueryBounded: (_tenant, _query, options) => {
						expect(options.profile).toBe("rawInteractive")
						expect(options.responseLimits).toEqual({ maxRows: 1000, maxBytes: 5_000_000 })
						return Effect.fail(limit)
					},
				}),
			)
			const failure = await Effect.runPromise(
				read({ ...input, kind }).pipe(Effect.flip, Effect.provide(AuditLogService.layerMemory)),
			)
			expect(failure).toBe(limit)
		})
		it("scopes every " + kind + " scan and preserves long spans", async () => {
			const q = await Effect.runPromise(queries[kind])
			expect(q.tenantScope).toBe("single-tenant")
			expect(q.rowSchemaSource).toBe("derived")
			expect(Str.split(q.sql, "traces.OrgId = 'org_shadow'")).toHaveLength(kind === "traces" ? 5 : 3)
			expect(q.sql).toContain("INTERVAL 3600 SECOND")
			expect(q.sql).toContain("traces.Duration <= 3600000000000")
			expect(q.sql).toContain("toStartOfFiveMinutes(traces.Timestamp)")
			expect(q.sql).toMatchSnapshot()
		})
	}
	it("decodes trace counts without losing hash precision or unknown parent status", async () => {
		const query = await Effect.runPromise(queries.traces)
		const series = [["60", "api", 1, "18446744073709551615", "9", "8", 0.125, "9", "2", "-1", ""]]
		const rows = await Effect.runPromise(query.decodeRows([{ shard: 1, series }]))
		expect(rows).toEqual([
			{ shard: 1, series: [[60, "api", 1, "18446744073709551615", 9, 8, 0.125, 9, 2, -1, ""]] },
		])
	})
	it("accepts context tuples and rejects a truncated series", async () => {
		const query = await Effect.runPromise(queries.context)
		const series = [[60, "api", "route", "", "123", 9, 8, 2, 0, 1, 0.125, 1.3, 1, 9, 2]]
		expect(await Effect.runPromise(query.decodeRows([{ shard: 1, series }]))).toEqual([
			{ shard: 1, series },
		])
		expect(
			await Effect.runPromise(Effect.isFailure(query.decodeRows([{ shard: 1, series: [[60]] }]))),
		).toBe(true)
	})
})
