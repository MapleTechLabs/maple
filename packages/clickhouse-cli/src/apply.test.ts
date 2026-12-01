import { describe, expect, it, vi } from "vitest"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { expandMigrationToSteps, migrations } from "@maple/domain/clickhouse"
import * as Apply from "./apply"

/** A statement the fake server refused. */
class Refused extends Schema.TaggedError<Refused>()("@maple/clickhouse-cli/test/Refused", {
	message: Schema.String,
}) {}

const refuse = (message: string) => Effect.fail(new Refused({ message }))
const applySchemaFeatures = (options: Parameters<typeof Apply.applySchemaFeatures<Refused, never>>[0]) =>
	Effect.runPromise(Apply.applySchemaFeatures(options))
const reconcileSchemaFeatures = (
	options: Parameters<typeof Apply.reconcileSchemaFeatures<Refused, never>>[0],
) => Effect.runPromise(Apply.reconcileSchemaFeatures(options))
/** The run's failure message, or "it succeeded". */
const failureOf = (
	steps: Parameters<typeof Apply.applyMigrationSteps>[0],
	execute: (sql: string) => Effect.Effect<string, Refused>,
) =>
	Effect.runPromise(
		Apply.applyMigrationSteps(steps, execute).pipe(
			Effect.as("it succeeded"),
			Effect.catch((error) => Effect.succeed(error.message)),
		),
	)

describe("applySchemaFeatures", () => {
	it("skips unsupported features without executing or recording them", async () => {
		const executed: string[] = []
		const recorded: string[] = []
		const result = await applySchemaFeatures({
			serverVersion: "24.8.12",
			appliedFeatureRevisions: new Map(),
			execute: (sql) =>
				Effect.sync(() => {
					executed.push(sql)
					return ""
				}),
			record: (feature) =>
				Effect.sync(() => {
					recorded.push(feature.id)
				}),
		})

		expect(executed).toEqual([])
		expect(recorded).toEqual([])
		expect(result.skippedFeatures[0]?.reason).toContain("requires ClickHouse 26.2.0+")
	})

	it("skips a feature whose revision is already recorded", async () => {
		const executed: string[] = []
		const recorded: string[] = []
		const result = await applySchemaFeatures({
			serverVersion: "26.2.1",
			appliedFeatureRevisions: new Map([["search_text_v1", 1]]),
			execute: (sql) =>
				Effect.sync(() => {
					executed.push(sql)
					return ""
				}),
			record: (feature) =>
				Effect.sync(() => {
					recorded.push(feature.id)
				}),
		})

		expect(executed).toEqual([])
		expect(recorded).toEqual([])
		expect(result.skippedFeatures[0]?.reason).toBe("already present")
	})

	it("does not record a partially applied feature and reports the failure", async () => {
		const executed: string[] = []
		const recorded: string[] = []
		const result = await applySchemaFeatures({
			serverVersion: "26.2.1",
			appliedFeatureRevisions: new Map(),
			execute: (sql) => {
				executed.push(sql)
				return executed.length === 2 ? refuse("DDL rejected") : Effect.succeed("")
			},
			record: (feature) =>
				Effect.sync(() => {
					recorded.push(feature.id)
				}),
		})

		expect(executed).toHaveLength(2)
		expect(recorded).toEqual([])
		expect(result.appliedFeatures).toEqual([])
		expect(result.skippedFeatures[0]?.reason).toBe("DDL rejected")
	})

	it("records only after every statement succeeds", async () => {
		const events: string[] = []
		const result = await applySchemaFeatures({
			serverVersion: "26.2.1",
			appliedFeatureRevisions: new Map(),
			execute: (sql) =>
				Effect.sync(() => {
					events.push(`execute:${sql}`)
					return ""
				}),
			record: (feature) =>
				Effect.sync(() => {
					events.push(`record:${feature.id}`)
				}),
		})

		expect(Arr.map(result.appliedFeatures, (feature) => feature.id)).toEqual(["search_text_v1"])
		expect(result.skippedFeatures).toEqual([])
		expect(events.at(-1)).toBe("record:search_text_v1")
		expect(Arr.every(events.slice(0, -1), (event) => Str.startsWith("execute:")(event))).toBe(true)
		expect(Arr.some(events, (event) => Str.includes("MATERIALIZE")(event))).toBe(false)
	})
})

describe("reconcileSchemaFeatures", () => {
	const optionalAdapters = {
		readServerVersion: Effect.succeed("26.2.1"),
		readAppliedFeatureRevisions: Effect.succeed(new Map<string, number>()),
		execute: () => Effect.succeed(""),
		record: () => Effect.void,
	}

	it("reports feature bookkeeping creation failures without rejecting", async () => {
		const result = await reconcileSchemaFeatures({
			...optionalAdapters,
			ensureBookkeeping: refuse("CREATE TABLE denied"),
		})

		expect(result.appliedFeatures).toEqual([])
		expect(result.skippedFeatures).toEqual([
			{
				id: "feature_reconciliation",
				description: "Reconcile optional schema features",
				reason: "CREATE TABLE denied",
			},
		])
	})

	it("reports feature bookkeeping read failures without rejecting", async () => {
		const result = await reconcileSchemaFeatures({
			...optionalAdapters,
			ensureBookkeeping: Effect.void,
			readAppliedFeatureRevisions: refuse("SELECT denied"),
		})

		expect(result.appliedFeatures).toEqual([])
		expect(result.skippedFeatures[0]?.reason).toBe("SELECT denied")
	})
})

describe("applyMigrationSteps", () => {
	const retentionStorage = Option.getOrThrow(
		Arr.findFirst(migrations, (migration) => migration.version === 77),
	)

	/** A cluster that rejects `failing`, and answers the DEFAULT read-back with `defaultNow`. */
	const cluster = (failing: string, defaultNow: string) => {
		const executed: string[] = []
		const execute = (sql: string) => {
			executed.push(sql)
			if (Str.startsWith(failing)(sql)) return refuse("BAD_ARGUMENTS")
			return Effect.succeed(
				Str.startsWith("SELECT default_expression")(sql)
					? `{"default_expression":"${defaultNow}"}\n`
					: "",
			)
		}
		return { executed, execute }
	}

	it("restores the DEFAULT, then restarts merges, when 0077's key ALTER fails; the ALTER's error stands", async () => {
		const steps = await Effect.runPromise(
			expandMigrationToSteps(retentionStorage, "maple", () => Effect.succeed("")),
		)
		const { executed, execute } = cluster("ALTER TABLE trace_index ADD COLUMN", "30")

		expect(await failureOf(steps, execute)).toBe("BAD_ARGUMENTS")
		expect(executed.slice(-4)).toEqual([
			"ALTER TABLE trace_index ADD COLUMN IF NOT EXISTS RetentionDays UInt16, MODIFY ORDER BY (OrgId, TraceId, ServiceName, Bucket, RetentionDays)",
			"ALTER TABLE trace_index MODIFY COLUMN RetentionDays UInt16 DEFAULT 30",
			"SELECT default_expression FROM system.columns WHERE database = 'maple' AND table = 'trace_index' AND name = 'RetentionDays' FORMAT JSONEachRow",
			"SYSTEM START MERGES trace_index",
		])
	})

	it("leaves merges stopped when the DEFAULT cannot be restored, and says what to run", async () => {
		const steps = await Effect.runPromise(
			expandMigrationToSteps(retentionStorage, "maple", () => Effect.succeed("")),
		)
		const { executed, execute } = cluster("ALTER TABLE trace_index MODIFY COLUMN", "")

		const failure = await failureOf(steps, execute)
		expect(failure).toMatch(/^BAD_ARGUMENTS\n/)
		expect(failure).toContain(
			"Run `ALTER TABLE trace_index MODIFY COLUMN RetentionDays UInt16 DEFAULT 30`, then `SYSTEM START MERGES trace_index`.",
		)
		expect(executed).not.toContain("SYSTEM START MERGES trace_index")
	})

	it("keeps the step's error when the restart fails too, and reports the failed restart", async () => {
		const warnings = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
		const failure = await failureOf(
			[{ name: "alter", sql: "ALTER", backfill: false, onFailure: "SYSTEM START MERGES t" }],
			(sql) => refuse(sql === "ALTER" ? "ALTER rejected" : "START rejected"),
		)
		expect(failure).toBe("ALTER rejected")
		expect(warnings).toHaveBeenCalledWith(expect.stringContaining("SYSTEM START MERGES t"))
		expect(warnings).toHaveBeenCalledWith(expect.stringContaining("START rejected"))
		warnings.mockRestore()
	})

	it("restarts nothing when a step outside a stopped pair fails", async () => {
		const executed: string[] = []
		const failure = await failureOf([{ name: "alter", sql: "ALTER", backfill: false }], (sql) => {
			executed.push(sql)
			return refuse("ALTER rejected")
		})
		expect(failure).toBe("ALTER rejected")
		expect(executed).toEqual(["ALTER"])
	})
})
