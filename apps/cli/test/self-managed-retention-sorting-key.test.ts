import { afterAll, beforeAll, expect, test } from "bun:test"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Array as Arr, Effect, Option, Predicate, Schema, String as Str, pipe } from "effect"
import {
	expandMigrationToSteps,
	isDropUnkeyedColumn,
	isRepairZeroKeyColumn,
	migrations,
	runZeroKeyRepair,
	type ExecFn,
} from "@maple/domain/clickhouse"
import { latestSnapshotStatements } from "@maple/domain/generated/clickhouse-schema"
import { Chdb } from "@maple/local-server/chdb"
import { decodeJsonEachRow } from "@maple/local-server/chdb-rows"
import {
	addSortingColumn,
	applyStepOperations,
} from "@maple/local-server/local-store-migrations/step-executor"
import { describeWithChdb } from "./libchdb-test-support"

const TABLES = ["trace_index", "trace_facets_hourly"] as const
const retentionStorage = Arr.findFirst(migrations, (migration) => migration.version === 77).pipe(
	Option.getOrThrow,
)

const snapshotTable = (name: string): string =>
	Arr.findFirst(latestSnapshotStatements, (stmt) =>
		Str.startsWith(`CREATE TABLE IF NOT EXISTS ${name} (`)(stmt),
	).pipe(Option.getOrThrow)

/** The table as a v76 cluster holds it: no RetentionDays, the key without it. */
const v76Table = (name: string): string =>
	pipe(
		snapshotTable(name),
		Str.replace(",\n    RetentionDays UInt16 DEFAULT 30", ""),
		Str.replace(/\nPRIMARY KEY \([^)]*\)/, ""),
		Str.replace(", RetentionDays)", ")"),
		Str.replace("toIntervalDay(least(RetentionDays, 30))", "INTERVAL 30 DAY"),
	)

/** 0077's statements for the two tables whose sorting key gains the column. */
const sortingKeyPart = {
	...retentionStorage,
	statements: Arr.filter(
		retentionStorage.statements,
		(stmt) =>
			isDropUnkeyedColumn(stmt) ||
			isRepairZeroKeyColumn(stmt) ||
			(Predicate.isString(stmt) &&
				Arr.some(
					TABLES,
					(table) =>
						Str.startsWith(`ALTER TABLE ${table} `)(stmt) ||
						Str.endsWith(` MERGES ${table}`)(stmt),
				)),
	),
}

const decodeKeyedColumn = decodeJsonEachRow(
	Schema.Struct({
		sortingKey: Schema.String,
		defaultExpression: Schema.String,
		days: Schema.String,
		rows: Schema.String,
	}),
)

const keyedColumn = (db: Chdb, table: string) =>
	decodeKeyedColumn(
		db.query(
			`SELECT (SELECT sorting_key FROM system.tables WHERE database = 'default' AND name = '${table}') AS sortingKey, (SELECT default_expression FROM system.columns WHERE database = 'default' AND table = '${table}' AND name = 'RetentionDays') AS defaultExpression, (SELECT toString(groupUniqArray(RetentionDays)) FROM ${table}) AS days, (SELECT toString(${table === "trace_index" ? "count()" : "sum(TraceCount)"}) FROM ${table}) AS rows FORMAT JSONEachRow`,
		),
	)[0]

/** One statement against chDB, its throw kept as the failure's text. */
const query = (db: Chdb, sql: string): Effect.Effect<string, string> =>
	Effect.try({ try: () => db.query(sql), catch: (cause) => String(cause) })

/** Plans and runs the key part as the CLI does, every statement through `exec`. */
const applyKeyPart = (db: Chdb, exec: ExecFn<string> = (sql) => query(db, sql)) =>
	Effect.runPromise(
		Effect.gen(function* () {
			const steps = yield* expandMigrationToSteps(sortingKeyPart, "default", (sql) => query(db, sql))
			yield* Effect.forEach(
				steps,
				(step) => (step.repair === undefined ? exec(step.sql) : runZeroKeyRepair(step.repair, exec)),
				{ discard: true },
			)
			return steps
		}),
	)

/** Runs each statement, and fails the apply right after the first one `crashedAfter` matches. */
const crashingAfter = (db: Chdb, crashedAfter: (sql: string) => boolean): ExecFn<string> => {
	let crashed = false
	return (sql) =>
		query(db, sql).pipe(
			Effect.flatMap((out) => {
				if (crashed || !crashedAfter(sql)) return Effect.succeed(out)
				crashed = true
				return Effect.fail(`crashed after ${sql}`)
			}),
		)
}

/** What an apply that must fail failed with. */
const failureOf = (apply: Promise<unknown>): Promise<string> =>
	apply.then(
		() => "it succeeded",
		(error: unknown) => String(error),
	)

/** A copy into the staging table that commits only its first row. */
const isCopy = (sql: string) => /^INSERT INTO \S+_retention_repair`? SELECT/.test(sql)
const shortCopy = (sql: string) => (isCopy(sql) ? `${sql} LIMIT 1` : sql)

describeWithChdb("a self-managed v76 store applies 0077's sorting-key change", () => {
	let root = ""
	let opened: Chdb | undefined
	const open = async (label: string, tables: (name: string) => string) => {
		const db = Chdb.open({
			dataDir: join(root, label),
			schemaSql: Arr.join(Arr.map(TABLES, tables), ";\n"),
		})
		opened = db
		db.exec(
			"INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp) VALUES ('o', 't', 's', now(), now(), now())",
		)
		db.exec(
			"INSERT INTO trace_facets_hourly (OrgId, Hour, ServiceName, SpanName, HasError, TraceCount) VALUES ('o', toStartOfHour(now()), 's', 'GET /', 0, 1)",
		)
		return db
	}

	beforeAll(async () => {
		root = await mkdtemp(join(tmpdir(), "maple-retention-sorting-key-"))
	})
	afterAll(async () => {
		opened?.close()
		if (root) await rm(root, { recursive: true, force: true })
	})

	/** The column joined the key with its DEFAULT, every row reads 30, and `rows` survived. */
	const expectKeyed = (db: Chdb, rows = "1") => {
		for (const table of TABLES) {
			db.exec(`OPTIMIZE TABLE ${table} FINAL`)
			const found = keyedColumn(db, table)
			expect(found?.sortingKey, table).toEndWith(", RetentionDays")
			expect(found?.defaultExpression, table).toBe("30")
			expect(found?.days, table).toBe("[30]")
			expect(found?.rows, table).toBe(rows)
		}
	}

	/**
	 * An earlier run that failed after the key ALTER and before the DEFAULT: merges restarted, a
	 * row arrived, and both the merge and the insert stored 0.
	 */
	const failBeforeDefault = (db: Chdb, alters: (table: string) => ReadonlyArray<string>) => {
		for (const table of TABLES) for (const statement of alters(table)) db.exec(statement)
		db.exec(
			"INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp) VALUES ('o', 'u', 's', now(), now(), now())",
		)
		db.exec(
			"INSERT INTO trace_facets_hourly (OrgId, Hour, ServiceName, SpanName, HasError, TraceCount) VALUES ('o', toStartOfHour(now()), 's', 'GET /', 0, 1)",
		)
		for (const table of TABLES) db.exec(`OPTIMIZE TABLE ${table} FINAL`)
		for (const table of TABLES) expect(keyedColumn(db, table)?.days, table).toBe("[0]")
	}
	const keyAlter = (table: string) =>
		Arr.filter(Arr.filter(sortingKeyPart.statements, Predicate.isString), (stmt) =>
			Str.startsWith(`ALTER TABLE ${table} ADD COLUMN`)(stmt),
		)

	test("a column an older snapshot pass added outside the key is dropped and re-added in it", async () => {
		const db = await open("repair", v76Table)
		for (const table of TABLES)
			db.exec(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS RetentionDays UInt16 DEFAULT 30`)
		await applyKeyPart(db)
		expectKeyed(db)
		db.close()
	}, 60_000)

	test("a clean v76 store gains the column in its key, and a rerun plans no drop", async () => {
		const db = await open("clean", v76Table)
		await applyKeyPart(db)
		expectKeyed(db)
		const rerun = await applyKeyPart(db)
		expect(Arr.filter(rerun, (step) => Str.includes("DROP COLUMN")(step.sql))).toEqual([])
		expectKeyed(db)
		db.close()
	}, 60_000)

	/** No staging table is left behind. */
	const expectNoStaging = (db: Chdb) =>
		expect(
			db.query(
				"SELECT name FROM system.tables WHERE name LIKE '%retention\\_repair%' FORMAT JSONEachRow",
			),
		).toBe("")

	test("0s an earlier failed run stored are moved to 30, and no row is lost", async () => {
		const db = await open("zeros", v76Table)
		failBeforeDefault(db, keyAlter)
		await applyKeyPart(db)
		expectKeyed(db, "2")
		expectNoStaging(db)
		db.close()
	}, 60_000)

	// The repair's crash points, in the order it runs them.
	const crashPoints = [
		["the copy", isCopy],
		[
			"the copy's check",
			(sql: string) => /^SELECT throwIf\(\(SELECT count\(\) FROM \S+_retention_repair`?\)/.test(sql),
		],
		["the rename", (sql: string) => Str.startsWith("RENAME TABLE")(sql)],
		["the delete", (sql: string) => Str.includes("DELETE WHERE RetentionDays = 0")(sql)],
		["a move", (sql: string) => Str.includes("MOVE PARTITION")(sql)],
		["the ready table's check", (sql: string) => Str.includes("FROM system.parts")(sql)],
	] as const

	for (const [point, crashedAfter] of crashPoints)
		test(`a rerun after a crash after ${point} neither duplicates nor leaves a 0`, async () => {
			const db = await open(`crash-${point}`, v76Table)
			failBeforeDefault(db, keyAlter)
			expect(await failureOf(applyKeyPart(db, crashingAfter(db, crashedAfter)))).toContain(
				"crashed after",
			)
			await applyKeyPart(db)
			expectKeyed(db, "2")
			expectNoStaging(db)
			db.close()
		}, 60_000)

	test("a copy that fails partway is copied again on the rerun, and no row is lost", async () => {
		const db = await open("partial-copy", v76Table)
		failBeforeDefault(db, keyAlter)
		const partial = crashingAfter(db, isCopy)
		expect(await failureOf(applyKeyPart(db, (sql) => partial(shortCopy(sql))))).toContain("crashed after")
		await applyKeyPart(db)
		expectKeyed(db, "2")
		expectNoStaging(db)
		db.close()
	}, 60_000)

	test("a short copy fails its check before any 0 row is deleted", async () => {
		const db = await open("short-copy", v76Table)
		failBeforeDefault(db, keyAlter)
		expect(await failureOf(applyKeyPart(db, (sql) => query(db, shortCopy(sql))))).toContain(
			"trace_index_retention_repair does not hold every 0 row of trace_index",
		)
		expect(keyedColumn(db, "trace_index")?.days).toBe("[0]")
		expect(keyedColumn(db, "trace_index")?.rows).toBe("2")
		await applyKeyPart(db)
		expectKeyed(db, "2")
		expectNoStaging(db)
		db.close()
	}, 60_000)

	test("0s a merge writes during the run itself are repaired before it ends", async () => {
		const db = await open("zeros-mid-run", v76Table)
		// A server restart between the stop and the DEFAULT: merges run, and a row lands as 0.
		await applyKeyPart(db, (sql) =>
			query(db, sql).pipe(Effect.tap(() => Effect.sync(() => restartMergesMidRun(sql)))),
		)
		expectKeyed(db, "2")
		expectNoStaging(db)
		db.close()

		/** After a column is added, merges run and a row lands as 0 before they stop again. */
		function restartMergesMidRun(sql: string) {
			const table = Arr.findFirst(TABLES, (name) =>
				Str.startsWith(`ALTER TABLE ${name} ADD COLUMN`)(sql),
			)
			if (Option.isSome(table)) {
				db.exec(`SYSTEM START MERGES ${table.value}`)
				db.exec(
					table.value === "trace_index"
						? "INSERT INTO trace_index (OrgId, TraceId, ServiceName, Bucket, MinTimestamp, MaxTimestamp) VALUES ('o', 'u', 's', now(), now(), now())"
						: "INSERT INTO trace_facets_hourly (OrgId, Hour, ServiceName, SpanName, HasError, TraceCount) VALUES ('o', toStartOfHour(now()), 's', 'GET /', 0, 1)",
				)
				db.exec(`OPTIMIZE TABLE ${table.value} FINAL`)
				expect(keyedColumn(db, table.value)?.days, table.value).toBe("[0]")
				db.exec(`SYSTEM STOP MERGES ${table.value}`)
			}
		}
	}, 60_000)

	const localOperations = () => {
		const sortingKey = (table: string) =>
			pipe(
				Arr.getUnsafe(keyAlter(table), 0),
				Str.replace(/^.*ORDER BY \((.*)\)$/, "$1"),
				Str.split(","),
				Arr.map(Str.trim),
			)
		return Arr.map(TABLES, (table) =>
			addSortingColumn(table, ["RetentionDays", "UInt16", "30"], sortingKey(table)),
		)
	}

	test("the local v69 step moves 0s a resumed store holds to 30, and no row is lost", async () => {
		const db = await open("local-zeros", v76Table)
		failBeforeDefault(db, keyAlter)
		applyStepOperations(db, localOperations())
		expectKeyed(db, "2")
		expectNoStaging(db)
		db.close()
	}, 60_000)

	for (const [point, crashedAfter] of crashPoints)
		test(`the local v69 step resumed after a crash after ${point} neither duplicates nor leaves a 0`, async () => {
			const db = await open(`local-crash-${point}`, v76Table)
			failBeforeDefault(db, keyAlter)
			let crashed = false
			const crashing = {
				query: (sql: string) => db.query(sql),
				exec: (sql: string) => {
					db.exec(sql)
					if (crashed || !crashedAfter(sql)) return
					crashed = true
					throw new Error(`crashed after ${sql}`)
				},
			}
			expect(() => applyStepOperations(crashing, localOperations())).toThrow("crashed after")
			applyStepOperations(db, localOperations())
			expectKeyed(db, "2")
			expectNoStaging(db)
			db.close()
		}, 60_000)

	test("a store created from the snapshot runs 0077 unchanged", async () => {
		const db = await open("fresh", snapshotTable)
		const steps = await applyKeyPart(db)
		expect(Arr.filter(steps, (step) => Str.includes("DROP COLUMN")(step.sql))).toEqual([])
		expectKeyed(db)
		db.close()
	}, 60_000)
})
