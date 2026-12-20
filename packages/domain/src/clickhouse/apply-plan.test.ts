import { describe, expect, it } from "vitest"
import type { BackfillSpec } from "./backfill"
import * as ApplyPlan from "./apply-plan"
import { type ExecFn, type ZeroKeyRepair } from "./apply-plan"
import type { ClickHouseMigration } from "./migrations"
import { migration_0077_retention_storage } from "./migrations/0077_retention_storage"
import { Array as Arr, Effect, Option, String as Str } from "effect"

const expandBackfill = (backfill: BackfillSpec, database: string, exec: ExecFn) =>
	Effect.runPromise(ApplyPlan.expandBackfill(backfill, database, exec))
const expandMigrationToSteps = (migration: ClickHouseMigration, database: string, exec: ExecFn) =>
	Effect.runPromise(ApplyPlan.expandMigrationToSteps(migration, database, exec))
const runZeroKeyRepair = (repair: ZeroKeyRepair, exec: ExecFn) =>
	Effect.runPromise(ApplyPlan.runZeroKeyRepair(repair, exec))

const spec: BackfillSpec = {
	kind: "backfill",
	target: "service_overview_spans",
	columns: ["OrgId", "Timestamp"],
	from: "traces",
	tsColumn: "Timestamp",
	select: "OrgId, toDateTime(Timestamp) AS Timestamp",
	where: "ParentSpanId = ''",
}

// min = 2026-01-01 06:00:00Z, max = 2026-01-03 09:00:00Z → spans 3 day windows.
const LO = Math.floor(Date.UTC(2026, 0, 1, 6, 0, 0) / 1000)
const HI = Math.floor(Date.UTC(2026, 0, 3, 9, 0, 0) / 1000)

const boundsExec =
	(lo: number, hi: number): ExecFn =>
	(sql) =>
		Effect.succeed(
			Str.includes("min(")(sql) && Str.includes("max(")(sql) ? `{"lo":${lo},"hi":${hi}}\n` : "",
		)

describe("expandBackfill", () => {
	it("splits into day-aligned half-open windows covering [min, max]", async () => {
		const steps = await expandBackfill(spec, "maple", boundsExec(LO, HI))
		expect(steps).toHaveLength(3)
		expect(Arr.every(steps, (s) => s.backfill)).toBe(true)
		expect(Arr.getUnsafe(steps, 0).sql).toContain(
			"Timestamp >= toDateTime('2026-01-01 00:00:00') AND Timestamp < toDateTime('2026-01-02 00:00:00')",
		)
		expect(Arr.getUnsafe(steps, 1).sql).toContain("toDateTime('2026-01-02 00:00:00')")
		expect(Arr.getUnsafe(steps, 2).sql).toContain(
			"Timestamp >= toDateTime('2026-01-03 00:00:00') AND Timestamp < toDateTime('2026-01-04 00:00:00')",
		)
		// distinct, stable, date-suffixed step names
		expect(new Set(Arr.map(steps, (s) => s.name)).size).toBe(3)
		expect(Arr.getUnsafe(steps, 0).name).toBe("backfill:service_overview_spans:2026-01-01")
	})
})

describe("expandMigrationToSteps", () => {
	it("keeps structural statements 1:1 and expands backfills inline in order", async () => {
		const migration: ClickHouseMigration = {
			version: 4,
			description: "test",
			statements: ["TRUNCATE TABLE IF EXISTS service_overview_spans", spec],
		}
		const steps = await expandMigrationToSteps(migration, "maple", boundsExec(LO, HI))
		expect(steps).toHaveLength(1 + 3)
		expect(Arr.getUnsafe(steps, 0).backfill).toBe(false)
		// TRUNCATE is not identifier-rewritten by qualify (relies on session db) — passes through.
		expect(Arr.getUnsafe(steps, 0).sql).toBe("TRUNCATE TABLE IF EXISTS service_overview_spans")
		expect(Arr.every(steps.slice(1), (s) => s.backfill)).toBe(true)
	})
})

describe("migration 0077's plan against the cluster", () => {
	/**
	 * A cluster where the column sits outside the key on `unkeyed` tables, and in the key on `keyed`
	 * ones, which hold 0 rows when `zeros`; `ready` lists the partitions a ready table left by an
	 * earlier run holds (`undefined`: no ready table). `executed` records every statement.
	 */
	const clusterWith = (
		unkeyed: ReadonlyArray<string>,
		keyed: ReadonlyArray<string> = [],
		zeros = false,
		ready?: ReadonlyArray<string>,
	) => {
		const executed: string[] = []
		const respond = (sql: string): string => {
			executed.push(sql)
			const names = (tables: ReadonlyArray<string>) =>
				Arr.some(tables, (table) => Str.includes(`table = '${table}'`)(sql))
			if (Str.includes("is_in_sorting_key = 0")(sql))
				return names(unkeyed) ? `{"name":"RetentionDays"}\n` : ""
			if (Str.includes("is_in_sorting_key = 1")(sql))
				return names(keyed) ? `{"name":"RetentionDays"}\n` : ""
			if (Str.includes("RetentionDays = 0 LIMIT 1")(sql)) return zeros ? `{"found":1}\n` : ""
			if (Str.includes("FROM system.tables")(sql))
				return ready === undefined ? "" : `{"name":"ready"}\n`
			if (Str.startsWith("SELECT DISTINCT partition_id")(sql))
				return Arr.join(
					Arr.map(ready ?? [], (p) => `${JSON.stringify({ p })}\n`),
					"",
				)
			return ""
		}
		const exec: ExecFn = (sql) => Effect.sync(() => respond(sql))
		return { executed, exec }
	}

	it("escapes backslashes and quotes in database and partition literals", async () => {
		const evilDb = "x\\' OR 1=1 --"
		const cluster = clusterWith([], ["trace_index"], true, ["2026\\' OR 1=1 --"])
		const steps = await expandMigrationToSteps(migration_0077_retention_storage, evilDb, cluster.exec)
		const restore = Option.getOrThrow(
			Arr.findFirst(steps, (step) => step.restoreBeforeRestart !== undefined).pipe(
				Option.flatMapNullishOr((step) => step.restoreBeforeRestart),
			),
		)
		expect(restore.verifySql).toContain("WHERE database = 'x\\\\\\' OR 1=1 --'")
		expect(
			Arr.some(cluster.executed, (sql) => Str.includes("WHERE database = 'x\\\\\\' OR 1=1 --'")(sql)),
		).toBe(true)
		const repair = Option.getOrThrow(
			Arr.findFirst(steps, (step) => step.repair?.spec.table === "trace_index").pipe(
				Option.flatMapNullishOr((step) => step.repair),
			),
		)
		cluster.executed.length = 0
		await runZeroKeyRepair(repair, cluster.exec)
		expect(
			Arr.some(cluster.executed, (sql) => Str.includes("WHERE database = 'x\\\\\\' OR 1=1 --'")(sql)),
		).toBe(true)
		expect(
			Arr.some(cluster.executed, (sql) =>
				Str.includes("MOVE PARTITION ID '2026\\\\\\' OR 1=1 --'")(sql),
			),
		).toBe(true)
	})
})
