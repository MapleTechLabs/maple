// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
// The one executor behind every row of `steps.ts`: clone the stopped store, alter
// the clone, bootstrap the target snapshot over it, verify, and never touch the source.
import { resolve } from "node:path"
import {
	Number as Num,
	DateTime,
	Effect,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import {
	finishZeroKeyRepairSql,
	keyColumnProbeSql,
	readyTableProbeSql,
	stagedPartitionsSql,
	zeroKeyRepairStatements,
	zeroKeyRowsProbeSql,
	type RepairZeroKeyColumnSpec,
} from "@maple/domain/clickhouse"
import { readRawTelemetryRetentionDays, type Chdb } from "../chdb"
import { decodeJsonObjectRows } from "../chdb-rows"
import type {
	LocalStoreMigrationModule,
	MigrationOperation,
	StateDispositionEntry,
} from "../local-store-migration-module"
import { localSchemaIdentity, localSchemaSnapshot } from "../local-schema-history"
import { assertPhysicalSchema } from "../schema-physical"
import {
	cloneStoreForStaging,
	expectedManifest,
	RAW_TABLES,
	rawRowCounts,
	retainedRawRowCounts,
	strictDecoder,
} from "./journal-codecs"
import { asMigrationError, LocalMigrationStepError, RowCountMismatch } from "./errors"

export { LocalMigrationStepError, RowCountMismatch } from "./errors"

/** Runs synchronous chDB work inside a module lifecycle, keeping typed failures as themselves. */
const inDb = <A>(run: () => A) => Effect.try({ try: run, catch: asMigrationError })

/** One typed schema change; each renders to idempotent SQL run against the staged target. */
export type StepOperation =
	| {
			readonly op: "add-columns"
			readonly table: string
			readonly columns: ReadonlyArray<readonly [name: string, type: string]>
	  }
	| { readonly op: "add-index"; readonly table: string; readonly index: string }
	| { readonly op: "drop-columns"; readonly table: string; readonly columns: ReadonlyArray<string> }
	| { readonly op: "drop"; readonly kind: "TABLE" | "VIEW"; readonly names: ReadonlyArray<string> }
	| { readonly op: "backfill"; readonly statements: ReadonlyArray<string> }
	| { readonly op: "modify-ttl"; readonly table: string; readonly ttl: string }
	| {
			readonly op: "add-sorting-column"
			readonly table: string
			readonly column: readonly [name: string, type: string, defaultExpression: string]
			readonly sortingKey: ReadonlyArray<string>
	  }

export const addColumns = (
	table: string,
	columns: ReadonlyArray<readonly [name: string, type: string]>,
): StepOperation => ({ op: "add-columns", table, columns })

/** `index` is everything after `ADD INDEX IF NOT EXISTS`. */
export const addIndex = (table: string, index: string): StepOperation => ({ op: "add-index", table, index })

export const dropColumns = (table: string, columns: ReadonlyArray<string>): StepOperation => ({
	op: "drop-columns",
	table,
	columns,
})

export const dropViews = (...names: ReadonlyArray<string>): StepOperation => ({
	op: "drop",
	kind: "VIEW",
	names,
})

/** chDB stores a materialized view as a table, so this also removes views; older steps spell it so. */
export const dropTables = (...names: ReadonlyArray<string>): StepOperation => ({
	op: "drop",
	kind: "TABLE",
	names,
})

export const backfill = (...statements: ReadonlyArray<string>): StepOperation => ({
	op: "backfill",
	statements,
})

/** `ttl` is the full TTL expression; MODIFY TTL replaces the table's previous one. */
export const modifyTtl = (table: string, ttl: string): StepOperation => ({ op: "modify-ttl", table, ttl })

/**
 * Adds a column and appends it to the sorting key in the ALTER that adds it (the only way a column
 * joins an existing key), then sets its DEFAULT, which ClickHouse refuses on a column added to the
 * key. Old parts read the DEFAULT. Merges on the table stop around the pair, so none can write the
 * column's 0 into a part before the DEFAULT exists. A failure between them leaves merges stopped
 * only on the staged target, which is never cut over; the stop lives in the chDB session, and a
 * resumed apply reruns every statement. A resumed store can hold 0s a merge wrote before the
 * DEFAULT existed, and ClickHouse refuses UPDATE on a key column, so the 0 rows then move to the
 * DEFAULT through a staging table (`RepairZeroKeyColumnSpec` in `@maple/domain/clickhouse`): each
 * statement is safe to rerun after a crash at any point, and a clean run stages nothing.
 * `sortingKey` is the full new key. Rerunning converges.
 */
export const addSortingColumn = (
	table: string,
	column: readonly [name: string, type: string, defaultExpression: string],
	sortingKey: ReadonlyArray<string>,
): StepOperation => ({ op: "add-sorting-column", table, column, sortingKey })

/** The `add-sorting-column` operation's 0-row repair, as the self-managed apply runs it. */
const zeroKeyRepair = (
	operation: Extract<StepOperation, { readonly op: "add-sorting-column" }>,
): RepairZeroKeyColumnSpec => ({
	kind: "repair-zero-key-column",
	table: operation.table,
	column: operation.column[0],
	value: Number(operation.column[2]),
})

/**
 * Runs each `add-sorting-column` repair from the store's state now, after `stepStatements`: what it
 * runs depends on the 0 rows and staging tables found, so it resumes from any crash point.
 */
const runZeroKeyRepairs = (
	db: Pick<Chdb, "query" | "exec">,
	operations: ReadonlyArray<StepOperation>,
): void => {
	const found = (sql: string) => decodeJsonObjectRows(db.query(sql)).length > 0
	for (const operation of operations) {
		if (operation.op !== "add-sorting-column") continue
		const spec = zeroKeyRepair(operation)
		const keyed = found(keyColumnProbeSql(spec, ""))
		const ready = keyed && found(readyTableProbeSql(spec, ""))
		const zeros = keyed && !ready && found(zeroKeyRowsProbeSql(spec, ""))
		const planned = zeroKeyRepairStatements(spec, "", { keyed, ready, zeros })
		for (const statement of planned.statements) db.exec(statement)
		if (!planned.finish) continue
		const partitions = Arr.flatMap(decodeJsonObjectRows(db.query(stagedPartitionsSql(spec, ""))), (row) =>
			typeof row.p === "string" ? [row.p] : [],
		)
		for (const statement of finishZeroKeyRepairSql(spec, "", partitions)) db.exec(statement)
	}
}

const operationSql = (operation: StepOperation): ReadonlyArray<string> => {
	switch (operation.op) {
		case "add-columns":
			return Arr.map(
				operation.columns,
				([name, type]) => `ALTER TABLE ${operation.table} ADD COLUMN IF NOT EXISTS ${name} ${type}`,
			)
		case "add-index":
			return [`ALTER TABLE ${operation.table} ADD INDEX IF NOT EXISTS ${operation.index}`]
		case "drop-columns":
			return Arr.map(
				operation.columns,
				(column) => `ALTER TABLE ${operation.table} DROP COLUMN IF EXISTS ${column}`,
			)
		case "drop":
			return Arr.map(operation.names, (name) => `DROP ${operation.kind} IF EXISTS ${name}`)
		case "backfill":
			return operation.statements
		case "modify-ttl":
			return [`ALTER TABLE ${operation.table} MODIFY TTL ${operation.ttl}`]
		case "add-sorting-column": {
			const [name, type, defaultExpression] = operation.column
			return [
				`SYSTEM STOP MERGES ${operation.table}`,
				`ALTER TABLE ${operation.table} ADD COLUMN IF NOT EXISTS ${name} ${type}, MODIFY ORDER BY (${Arr.join(operation.sortingKey, ", ")})`,
				`ALTER TABLE ${operation.table} MODIFY COLUMN ${name} ${type} DEFAULT ${defaultExpression}`,
				`SYSTEM START MERGES ${operation.table}`,
			]
		}
	}
}

/** Runs a list of operations: their statements, then any 0-row repair. */
export const applyStepOperations = (
	db: Pick<Chdb, "query" | "exec">,
	operations: ReadonlyArray<StepOperation>,
): void => {
	for (const statement of stepStatements(operations)) db.exec(statement)
	runZeroKeyRepairs(db, operations)
}

/** The exact statements a list of operations runs, in order (a 0-row repair runs after). */
export const stepStatements = (operations: ReadonlyArray<StepOperation>): ReadonlyArray<string> =>
	Arr.flatMap(operations, operationSql)

/** A count compared on the target in verify against the value the source recorded. */
export interface CountCheck {
	readonly key: string
	/** Target query; defaults to the key's own source query. */
	readonly sql?: string
	readonly failure: (expected: string, found: string) => string
}

/** Extra row counts a step records on the source and re-checks on the target. */
export interface StepCounts {
	/** Journal key the counts persist under: part of the resume format, never rename it. */
	readonly group: string
	/** `toString(...) AS count` queries run on the source in preflight, in this order. */
	readonly measure: ReadonlyArray<readonly [key: string, sql: string]>
	/** Every check's query runs first, then the comparisons fail in this order. */
	readonly checks: ReadonlyArray<CountCheck>
}

export const unchangedRowCount = (key: string): CountCheck => ({
	key,
	failure: (expected, found) => `${key} row count changed: expected ${expected}, found ${found}`,
})

/** Journal state every step persists; `StepCounts.group` adds one more key. */
export interface StepState {
	readonly module: string
	readonly version: 1
	readonly rawRows: Readonly<Record<string, string>>
	readonly retentionDays?: number
	/** UTC day the raw counts were taken; absent in journals from older binaries. */
	readonly countedOn?: string
	readonly [group: string]: unknown
}

/** Journaled step progress: `INSTALLED`, or the flat record a custom step's schema decodes. */
export type StepProgress = { readonly [field: string]: string | number | boolean }

/** The escape hatch: runs inside the bootstrapped target session and owns its own progress. */
export interface StepCustom {
	/** Strictly decodes the journaled progress; `apply` returns the same shape. */
	readonly progress: Schema.Codec<StepProgress, unknown>
	readonly apply: (db: Pick<Chdb, "query" | "exec">, state: StepState) => StepProgress
	readonly verify: (db: Pick<Chdb, "query" | "exec">, state: StepState, progress: StepProgress) => void
}

export const customStep = <Progress extends StepProgress>(custom: {
	readonly progress: Schema.Codec<Progress, unknown>
	readonly apply: (db: Pick<Chdb, "query" | "exec">, state: StepState) => Progress
	readonly verify: (db: Pick<Chdb, "query" | "exec">, state: StepState, progress: Progress) => void
}): StepCustom => {
	const decodeProgress = strictDecoder(custom.progress)
	return {
		progress: custom.progress,
		apply: custom.apply,
		verify: (db, state, progress) => custom.verify(db, state, decodeProgress(progress)),
	}
}

export interface StepSpec {
	readonly id: string
	readonly from: number
	readonly to: number
	readonly description: string
	/** Completes "The clean stopped v<from> store is cloned byte-for-byte before ...". */
	readonly clonedBefore: string
	/** Runs on the clone under the v<from> DDL: what an `IF NOT EXISTS` bootstrap cannot do. */
	readonly beforeBootstrap?: ReadonlyArray<StepOperation>
	/** Runs in the session that bootstrapped the v<to> snapshot. */
	readonly afterBootstrap?: ReadonlyArray<StepOperation>
	readonly counts?: StepCounts
	readonly custom?: StepCustom
	/** Plan lines between the derived clone and verify lines, all in the copying phase. */
	readonly plan: ReadonlyArray<readonly [id: string, description: string]>
	readonly verifies: string
	readonly dispositions: ReadonlyArray<StateDispositionEntry>
}

/** A row of the step table: its id and versions follow from its position. */
export type StepRow = Omit<StepSpec, "id" | "from" | "to" | "verifies"> & {
	/** The id's suffix; with the position it is the journal key, so it never changes once shipped. */
	readonly slug: string
	/** Defaults to the plain physical-schema and raw-count check. */
	readonly verifies?: string
}

const padVersion = Str.padStart(4, "0")

/** Row `i` migrates v(i+1) to v(i+2); v0 -> v1 is the hand-written legacy module. */
export const stepSpecs = (rows: ReadonlyArray<StepRow>): ReadonlyArray<StepSpec> =>
	Arr.map(rows, ({ slug, verifies, ...row }, index) => {
		const from = Num.increment(index)
		const to = Num.increment(from)
		return {
			...row,
			id: `local-${padVersion(String(from))}-to-${padVersion(String(to))}-${slug}`,
			from,
			to,
			verifies: verifies ?? `Verify the v${to} physical schema and the retained raw telemetry counts`,
		}
	})

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === "object" && value !== null && !Arr.isArray(value)

const isCount = (value: unknown): value is string => typeof value === "string" && /^\d+$/.test(value)

const INSTALLED = Object.freeze({ installed: true })

/** Compile one table row into the coordinator's module interface. */
export const stepModule = (spec: StepSpec): LocalStoreMigrationModule<StepState, StepProgress> => {
	const source = localSchemaSnapshot(spec.from)
	const target = localSchemaSnapshot(spec.to)
	const label = `v${spec.from} -> v${spec.to}`
	const fail = (message: string): never => {
		throw new LocalMigrationStepError({ message, moduleId: spec.id })
	}
	const countKeys = spec.counts === undefined ? [] : Arr.map(spec.counts.measure, ([key]) => key)
	const measureSql = new Map(spec.counts?.measure ?? [])

	// Messages and check order match the hand-written decoders these steps replaced.
	const decodeRawRows = (value: unknown): Readonly<Record<string, string>> => {
		if (!isRecord(value)) return fail(`${label} rawRows must be an object`)
		const counts: Record<string, string> = {}
		for (const table of RAW_TABLES) {
			const count = value[table]
			if (!isCount(count)) return fail(`${label} rawRows.${table} must be an unsigned decimal string`)
			counts[table] = count
		}
		if (Arr.some(Rec.keys(value), (table) => !RAW_TABLES.includes(table)))
			return fail(`${label} rawRows contains an unknown table`)
		return counts
	}

	const decodeCountGroup = (group: string, value: unknown): ReadonlyMap<string, string> => {
		if (!isRecord(value)) return fail(`${label} ${group} must be an object`)
		if (Arr.some(Rec.keys(value), (key) => !countKeys.includes(key)))
			return fail(`${label} ${group} contains an unknown field`)
		const counts = new Map<string, string>()
		for (const key of countKeys) {
			const count = value[key]
			if (!isCount(count)) return fail(`${label} ${group}.${key} must be an unsigned decimal string`)
			counts.set(key, count)
		}
		return counts
	}

	const makeState = (
		rawRows: Readonly<Record<string, string>>,
		counts: Readonly<Record<string, string>> | undefined,
		retentionDays: number | undefined,
		countedOn: string | undefined,
	): StepState => {
		const state: StepState = {
			module: spec.id,
			version: 1,
			rawRows,
			...(spec.counts === undefined || counts === undefined
				? undefined
				: { [spec.counts.group]: counts }),
			...Option.match(Option.fromUndefinedOr(retentionDays), {
				onNone: () => undefined,
				onSome: (retentionDays) => ({ retentionDays }),
			}),
		}
		return countedOn === undefined ? state : { ...state, countedOn }
	}

	const decodeState = (value: unknown): StepState => {
		if (!isRecord(value)) return fail(`${label} state must be an object`)
		const allowed = new Set(["module", "version", "rawRows", "retentionDays", "countedOn"])
		if (spec.counts !== undefined) allowed.add(spec.counts.group)
		if (Arr.some(Rec.keys(value), (key) => !allowed.has(key)))
			return fail(`${label} state contains an unknown field`)
		if (value.module !== spec.id || value.version !== 1)
			return fail(`${label} state has an unsupported module or version`)
		const retentionDays = value.retentionDays
		if (
			retentionDays !== undefined &&
			(typeof retentionDays !== "number" || !Number.isSafeInteger(retentionDays))
		)
			return fail(`${label} retentionDays must be an integer`)
		const countedOn = value.countedOn
		if (
			countedOn !== undefined &&
			(typeof countedOn !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(countedOn))
		)
			return fail(`${label} countedOn must be a YYYY-MM-DD day`)
		const rawRows = decodeRawRows(value.rawRows)
		const counts = Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(spec.counts), (counts) =>
				Rec.fromEntries(decodeCountGroup(counts.group, value[counts.group])),
			),
		)
		return makeState(rawRows, counts, retentionDays, countedOn)
	}

	const decodeCustomProgress = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(spec.custom), (custom) => strictDecoder(custom.progress)),
	)
	const decodeProgress = (value: unknown): StepProgress | undefined => {
		if (value === undefined) return undefined
		if (decodeCustomProgress !== undefined) return decodeCustomProgress(value)
		if (
			!isRecord(value) ||
			Arr.some(Rec.keys(value), (key) => key !== "installed") ||
			value.installed !== true
		)
			return fail(`${label} progress is invalid`)
		return INSTALLED
	}

	const scalarCount = (db: Pick<Chdb, "query" | "exec">, sql: string): string => {
		const count = decodeJsonObjectRows(db.query(sql))[0]?.count
		return isCount(count) ? count : fail(`${label} count query returned no row: ${sql}`)
	}

	const run = (
		db: Pick<Chdb, "query" | "exec">,
		operations: ReadonlyArray<StepOperation> | undefined,
	): void => applyStepOperations(db, operations ?? [])

	const verifyCounts = (db: Pick<Chdb, "query" | "exec">, counts: StepCounts, state: StepState): void => {
		const expected = decodeCountGroup(counts.group, state[counts.group])
		const found = Arr.map(counts.checks, (check) => ({
			check,
			count: scalarCount(
				db,
				check.sql ??
					measureSql.get(check.key) ??
					fail(`${label} has no count query for ${check.key}`),
			),
		}))
		for (const { check, count } of found) {
			const want = expected.get(check.key) ?? fail(`${label} ${counts.group} has no ${check.key}`)
			if (count !== want)
				throw new RowCountMismatch({
					message: `${label} ${check.failure(want, count)}`,
					moduleId: spec.id,
					table: check.key,
					expected: want,
					actual: count,
				})
		}
	}

	const operations: ReadonlyArray<MigrationOperation> = [
		{
			id: `clone-v${spec.from}-store`,
			description: `Clone the stopped v${spec.from} store into the staged migration target`,
			requiresQuiescence: true,
			phase: "target-created",
		},
		...Arr.map(spec.plan, ([id, description]): MigrationOperation => ({
			id,
			description,
			requiresQuiescence: true,
			phase: "copying",
		})),
		{
			id: `verify-v${spec.to}-schema`,
			description: spec.verifies,
			requiresQuiescence: true,
			phase: "copy-verified",
		},
	]

	return {
		id: spec.id,
		moduleVersion: 1,
		description: spec.description,
		from: localSchemaIdentity(spec.from),
		to: localSchemaIdentity(spec.to),
		operations,
		dispositions: [
			{
				name: "local store",
				classification: "authoritative",
				disposition: "preserve-exact",
				guarantee: `The clean stopped v${spec.from} store is cloned byte-for-byte before ${spec.clonedBefore}.`,
			},
			...spec.dispositions,
		],
		decodeState,
		decodeProgress,
		preflight: (context) =>
			Effect.gen(function* () {
				yield* context.ensureCapacity
				const retentionDays = yield* inDb(() => readRawTelemetryRetentionDays(context.dataDir))
				const now = yield* DateTime.now
				const countedOn = DateTime.formatIsoDateUtc(now)
				const measured = yield* context.openSource(
					(db) =>
						inDb(() => {
							const manifest = expectedManifest(source.manifest, retentionDays)
							assertPhysicalSchema(db, manifest)
							const rawRows = retainedRawRowCounts(db, manifest, countedOn)
							const counts = Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(spec.counts), (counts) =>
									Arr.map(
										counts.measure,
										([key, sql]) => [key, scalarCount(db, sql)] as const,
									),
								),
							)
							return {
								rawRows,
								counts: Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(counts), Rec.fromEntries),
								),
							}
						}),
					{ schemaSql: source.sql, bootstrapSchema: false },
				)
				return makeState(measured.rawRows, measured.counts, retentionDays, countedOn)
			}),
		prepareTarget: (context, state) =>
			Effect.gen(function* () {
				yield* context.closeStores
				const sourceDir = resolve(context.sourceDataDir)
				const targetDir = resolve(context.targetDataDir)
				if (sourceDir !== targetDir) yield* cloneStoreForStaging(sourceDir, targetDir)
				return state
			}),
		apply: (context, state) =>
			Effect.gen(function* () {
				if ((spec.beforeBootstrap ?? []).length > 0)
					yield* context.openTarget((db) => inDb(() => run(db, spec.beforeBootstrap)), {
						schemaSql: source.sql,
						bootstrapSchema: false,
					})
				return yield* context.openTarget(
					(db) =>
						inDb(() => {
							run(db, spec.afterBootstrap)
							return spec.custom === undefined ? INSTALLED : spec.custom.apply(db, state)
						}),
					{ schemaSql: target.sql, bootstrapSchema: true },
				)
			}),
		verify: (context, state, progress) =>
			context.openTarget(
				(db) =>
					Effect.gen(function* () {
						const targetRows = yield* inDb(() => {
							assertPhysicalSchema(db, expectedManifest(target.manifest, state.retentionDays))
							// Counted against the source's TTLs, as at preflight; older journals compare exact.
							return typeof state.countedOn === "string"
								? retainedRawRowCounts(
										db,
										expectedManifest(source.manifest, state.retentionDays),
										state.countedOn,
									)
								: rawRowCounts(db)
						})
						const mismatch = Arr.findFirst(
							RAW_TABLES,
							(table) => targetRows[table] !== state.rawRows[table],
						)
						if (Option.isSome(mismatch))
							return yield* new RowCountMismatch({
								message: `${label} raw telemetry verification failed for ${mismatch.value}`,
								moduleId: spec.id,
								table: mismatch.value,
								expected: state.rawRows[mismatch.value] ?? "0",
								actual: targetRows[mismatch.value] ?? "0",
							})
						yield* inDb(() => {
							if (spec.counts !== undefined) verifyCounts(db, spec.counts, state)
							spec.custom?.verify(db, state, progress)
						})
					}),
				{ schemaSql: target.sql, bootstrapSchema: false },
			),
		recover: (_context, state, progress) => Effect.succeed({ state, progress }),
	}
}
