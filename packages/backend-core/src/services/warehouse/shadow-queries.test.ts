import { describe, expect, it } from "vitest"
import { Array as Arr, Effect, String as Str } from "effect"
import { baselineWarehouseCapabilities } from "@maple/query-engine"
import { OrgId, UserId } from "@maple/domain/http"
import { systemTenant } from "../auth/system-tenant"
import { WarehouseResponseLimitError } from "@maple/query-engine/execution"
import { snapshot } from "../audit/audit-access"
import { AuditLogService, makeMemoryAuditLog } from "../audit/AuditLogService"
import { makeWarehouseServiceStub } from "./warehouse-test-support"
import { compileShadow, makeShadowRead } from "./shadow-queries"

const input = {
	tenant: systemTenant(OrgId.make("org_shadow"), UserId.make("system-smart-alerts")),
	startTime: "2026-01-01 10:00:00",
	endTime: "2026-01-01 10:03:00",
}
const queries = compileShadow(input, "column")
describe("shadow aggregate contract", () => {
	for (const kind of ["traces", "context"] as const) {
		it.each(["bytes", "rows"] as const)(
			"audits denied " + kind + " reads at the %s limit",
			async (budget) => {
				const audit = makeMemoryAuditLog()
				const limit = new WarehouseResponseLimitError({ kind: budget, message: "response too large" })
				const read = makeShadowRead(
					makeWarehouseServiceStub({
						compiledQueryBounded: (_tenant, _query, options) => {
							expect(options.requireOrgCredentials).toBe(true)
							expect(options.profile).toBe("aggregation")
							expect(options.settings).toEqual({ maxThreads: 2 })
							expect(options.responseLimits).toEqual({ maxRows: 1000, maxBytes: 5_000_000 })
							return Effect.fail(limit)
						},
					}),
				)
				const failure = await Effect.runPromise(
					read({ ...input, kind }).pipe(Effect.flip, Effect.provideService(AuditLogService, audit)),
				)
				expect(failure).toBe(limit)
				const entries = await Effect.runPromise(
					audit.list(input.tenant.orgId, { limit: 10, offset: 0 }),
				)
				expect(entries).toMatchObject([
					{
						action: "telemetry.sql_executed",
						outcome: "denied",
						denialReason: limit.message,
						metadata: { context: "smart_alerts.shadow" },
					},
				])
			},
		)
		it("scopes every " + kind + " scan and preserves long spans", async () => {
			const q =
				kind === "traces"
					? await Effect.runPromise(queries.traces)
					: await Effect.runPromise(queries.context)
			expect(q.tenantScope).toBe("single-tenant")
			expect(q.rowSchemaSource).toBe("derived")
			expect(Str.split(q.sql, "traces.OrgId = 'org_shadow'")).toHaveLength(kind === "traces" ? 5 : 3)
			expect(q.sql).toContain("INTERVAL 3600 SECOND")
			expect(q.sql).toContain("traces.Duration <= 3600000000000")
			expect(q.sql).toContain("toStartOfFiveMinutes(traces.Timestamp)")
			expect(q.sql).toMatchSnapshot()
		})
	}
	it.each([
		{ migrated: "at", columns: ["traces.DeploymentEnv"], filter: "traces.DeploymentEnv = 'production'" },
		{
			migrated: "below",
			columns: [],
			filter: "traces.ResourceAttributes['deployment.environment.name']",
		},
	])(
		"filters by what a cluster $migrated migration 0088 holds, and audits the read",
		async ({ columns, filter }) => {
			const audit = makeMemoryAuditLog()
			const ran: Array<string> = []
			const read = makeShadowRead({
				...makeWarehouseServiceStub(),
				compiledQueryBounded: (_tenant, compiled) => {
					if (typeof compiled !== "function") return Effect.die("expected a capability compile")
					const capabilities = { ...baselineWarehouseCapabilities(), columns: new Set(columns) }
					return compiled(capabilities).pipe(
						Effect.tap(({ sql }) => Effect.sync(() => ran.push(sql))),
						Effect.orDie,
						Effect.as([]),
					)
				},
			})
			await Effect.runPromise(
				read({ ...input, kind: "context" }).pipe(Effect.provideService(AuditLogService, audit)),
			)
			const entries = await Effect.runPromise(audit.list(input.tenant.orgId, { limit: 10, offset: 0 }))
			expect(ran).toEqual([expect.stringContaining(filter)])
			// All the audit log keeps of a statement; the environment filter comes after its cut.
			expect(entries).toMatchObject(Arr.map(ran, (sql) => ({ metadata: { sql: snapshot(sql) } })))
		},
	)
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
