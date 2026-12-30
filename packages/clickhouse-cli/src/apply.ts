/**
 * Apply Maple's ClickHouse migrations to a target server.
 *
 * Mirrors the API's `ClickHouseSchemaApplyWorkflow`: idempotent (every CREATE
 * has `IF NOT EXISTS`), tracks applied versions in the shared bookkeeping
 * tables, and qualifies every statement with the target database. Lives here
 * so airgapped customers can apply the schema without booting the Maple API.
 */

import {
	expandMigrationToSteps,
	clickHouseSchemaFeatures,
	featureSupportedByVersion,
	migrations as clickHouseMigrations,
	migrationFailureIsSkippable,
	dropRetiredViewSql,
	retiredViews,
	renderStatementFull,
	createSchemaFeaturesTableSql,
	createSchemaMigrationsTableSql,
	quoteClickHouseString,
	recordFeatureSql,
	recordMigrationSql,
	selectAppliedMigrationsSql,
	selectAppliedVersionsSql,
	selectFeatureRevisionsSql,
	defaultRestored,
	runZeroKeyRepair,
	type ApplyStep,
	type RestoreDefault,
} from "@maple/domain/clickhouse"
import { Array as Arr, Effect, Option, Predicate, Schema, String as Str } from "effect"
import type { HttpClient } from "effect/http"
import { exec, ping, type ClickHouseConfig, type ClickHouseFailure } from "./client"

type SchemaFeature = (typeof clickHouseSchemaFeatures)[number]
type Execute<E, R> = (sql: string) => Effect.Effect<string, E, R>

/** A step inside a STOP/START MERGES pair failed and its key column DEFAULT could not be restored. */
export class MergesLeftStoppedError extends Schema.TaggedError<MergesLeftStoppedError>()(
	"@maple/clickhouse-cli/MergesLeftStoppedError",
	{ message: Schema.String, cause: Schema.Defect() },
) {}

export type ApplyFailure = ClickHouseFailure | MergesLeftStoppedError

const AppliedRow = Schema.Struct({
	version: Schema.Number,
	applied_at: Schema.String,
	description: Schema.String,
})
type AppliedRow = typeof AppliedRow.Type

/** All bundled migrations, in version order. */
export const bundledMigrations = clickHouseMigrations

interface MigrationSummary {
	readonly version: number
	readonly description: string
}
interface FeatureSummary {
	readonly id: string
	readonly description: string
}

export interface ApplyResult {
	readonly applied: ReadonlyArray<MigrationSummary>
	readonly skipped: ReadonlyArray<MigrationSummary & { readonly reason?: string }>
	readonly appliedFeatures: ReadonlyArray<FeatureSummary>
	readonly skippedFeatures: ReadonlyArray<FeatureSummary & { readonly reason: string }>
}

export interface SchemaFeaturePlan {
	readonly id: string
	readonly description: string
	readonly state: "pending" | "unsupported"
	readonly reason?: string
	readonly statements: ReadonlyArray<string>
}

interface ApplySchemaFeaturesOptions<E, R> {
	readonly serverVersion: string
	readonly appliedFeatureRevisions: ReadonlyMap<string, number>
	readonly execute: Execute<E, R>
	readonly record: (feature: SchemaFeature) => Effect.Effect<void, E, R>
}

interface ReconcileSchemaFeaturesOptions<E, R> {
	readonly ensureBookkeeping: Effect.Effect<void, E, R>
	readonly readServerVersion: Effect.Effect<string, E, R>
	readonly readAppliedFeatureRevisions: Effect.Effect<ReadonlyMap<string, number>, E, R>
	readonly execute: Execute<E, R>
	readonly record: ApplySchemaFeaturesOptions<E, R>["record"]
}

type FeatureResult = Pick<ApplyResult, "appliedFeatures" | "skippedFeatures">
type FeatureOutcome =
	| { readonly _tag: "applied"; readonly feature: FeatureSummary }
	| { readonly _tag: "skipped"; readonly feature: FeatureSummary & { readonly reason: string } }

const errorMessage = (error: unknown): string => (Predicate.isError(error) ? error.message : String(error))

const writeStderr = (text: string) => Effect.sync(() => process.stderr.write(text))

/** Whether the feature's sorting key already holds what its statements would set. */
const sortingKeySatisfied = <E, R>(feature: SchemaFeature, execute: Execute<E, R>) => {
	const expected = feature.satisfiedBySortingKey
	if (expected === undefined) return Effect.succeed(false)
	const table = quoteClickHouseString(expected.table)
	return execute(
		`SELECT sorting_key FROM system.tables WHERE database = currentDatabase() AND name = ${table} FORMAT JSONEachRow`,
	).pipe(
		Effect.map(
			(result) =>
				normalizeExpression(
					Arr.head(parseSortingKeyRows(result)).pipe(
						Option.flatMapNullishOr((row) => row.sorting_key),
						Option.getOrElse(() => ""),
					),
				) === normalizeExpression(expected.expected),
		),
	)
}

/**
 * Execute optional feature DDL against an injected adapter. A feature is
 * recorded only after every statement succeeds; failures remain retryable and
 * never invalidate already-applied correctness migrations.
 */
export const applySchemaFeatures = <E, R>(
	options: ApplySchemaFeaturesOptions<E, R>,
): Effect.Effect<FeatureResult, never, R> =>
	Effect.forEach(clickHouseSchemaFeatures, (feature): Effect.Effect<FeatureOutcome, never, R> => {
		const summary = { id: feature.id, description: feature.description }
		const skip = (reason: string) =>
			Effect.succeed<FeatureOutcome>({ _tag: "skipped", feature: { ...summary, reason } })
		if (!featureSupportedByVersion(feature, options.serverVersion))
			return skip(`requires ClickHouse ${feature.minClickHouseVersion}+`)
		if ((options.appliedFeatureRevisions.get(feature.id) ?? 0) >= feature.revision)
			return skip("already present")
		return sortingKeySatisfied(feature, options.execute).pipe(
			Effect.flatMap((satisfied) =>
				satisfied
					? Effect.void
					: Effect.forEach(feature.statements, options.execute, { discard: true }),
			),
			Effect.andThen(options.record(feature)),
			Effect.as<FeatureOutcome>({ _tag: "applied", feature: summary }),
			Effect.catch((error) => skip(errorMessage(error))),
		)
	}).pipe(
		Effect.map((outcomes) => ({
			appliedFeatures: Arr.flatMap(outcomes, (o) => (o._tag === "applied" ? [o.feature] : [])),
			skippedFeatures: Arr.flatMap(outcomes, (o) => (o._tag === "skipped" ? [o.feature] : [])),
		})),
	)

/**
 * Best-effort boundary around all optional feature bookkeeping and DDL.
 * Correctness migrations have already completed before this runs.
 */
export const reconcileSchemaFeatures = <E, R>(
	options: ReconcileSchemaFeaturesOptions<E, R>,
): Effect.Effect<FeatureResult, never, R> =>
	Effect.gen(function* () {
		yield* options.ensureBookkeeping
		const serverVersion = yield* options.readServerVersion
		const appliedFeatureRevisions = yield* options.readAppliedFeatureRevisions
		return yield* applySchemaFeatures({
			serverVersion,
			appliedFeatureRevisions,
			execute: options.execute,
			record: options.record,
		})
	}).pipe(
		Effect.catch((error) =>
			Effect.succeed<FeatureResult>({
				appliedFeatures: [],
				skippedFeatures: [
					{
						id: "feature_reconciliation",
						description: "Reconcile optional schema features",
						reason: errorMessage(error),
					},
				],
			}),
		),
	)

/**
 * Run a migration's planned steps in order. A step that fails inside a STOP/START MERGES pair
 * restarts merges first (`onFailure`); the step's own error is the one it fails with. When the pair
 * sets a key column's DEFAULT, that DEFAULT is restored and checked first: if it cannot be confirmed,
 * merges stay stopped (a merge would store 0) and the error names the statements to run by hand.
 * A 0-row repair step runs the statements it decides on from the server's state.
 */
export const applyMigrationSteps = <E, R>(
	steps: ReadonlyArray<ApplyStep>,
	execute: Execute<E, R>,
): Effect.Effect<void, E | MergesLeftStoppedError, R> =>
	Effect.forEach(
		steps,
		(step) =>
			(step.repair === undefined ? execute(step.sql) : runZeroKeyRepair(step.repair, execute)).pipe(
				Effect.catch((error) => recoverFailedStep(step, error, execute)),
			),
		{ discard: true },
	)

const recoverFailedStep = <E, R>(
	step: ApplyStep,
	error: E,
	execute: Execute<E, R>,
): Effect.Effect<never, E | MergesLeftStoppedError, R> =>
	Effect.gen(function* () {
		const restart = step.onFailure
		if (restart === undefined) return yield* Effect.fail(error)
		const restore = step.restoreBeforeRestart
		if (restore !== undefined) {
			const restored = yield* restoreDefault(restore, execute)
			if (!restored)
				return yield* new MergesLeftStoppedError({
					message: `${errorMessage(error)}\n${restore.recovery}`,
					cause: error,
				})
		}
		// The step's error is what the apply reports; a failed restart is printed so it is not lost.
		yield* execute(restart).pipe(
			Effect.catch((restartError) =>
				writeStderr(
					`warning: restarting merges failed (${restart}): ${errorMessage(restartError)}\n`,
				),
			),
		)
		return yield* Effect.fail(error)
	})

/** Sets the DEFAULT again, then reads it back; any failure leaves it unconfirmed. */
const restoreDefault = <E, R>(
	restore: RestoreDefault,
	execute: Execute<E, R>,
): Effect.Effect<boolean, never, R> => {
	const warn = (what: string, sql: string) => (error: E) =>
		writeStderr(`warning: ${what} failed (${sql}): ${errorMessage(error)}\n`).pipe(
			Effect.as(Option.none<string>()),
		)
	return execute(restore.sql).pipe(
		Effect.asVoid,
		Effect.catch(warn("restoring the key column DEFAULT", restore.sql)),
		Effect.andThen(
			execute(restore.verifySql).pipe(
				Effect.asSome,
				Effect.catch(warn("reading back the key column DEFAULT", restore.verifySql)),
			),
		),
		Effect.map((response) => Option.isSome(response) && defaultRestored(restore, response.value)),
	)
}

type MigrationOutcome =
	| { readonly _tag: "applied"; readonly migration: MigrationSummary }
	| { readonly _tag: "skipped"; readonly migration: MigrationSummary & { readonly reason?: string } }

/**
 * Apply any unapplied migrations to the target server. Already-applied
 * migrations are skipped. Returns a summary so the caller can render a
 * sensible CLI report.
 */
export const applyMigrations = (
	config: ClickHouseConfig,
): Effect.Effect<ApplyResult, ApplyFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const execute = (sql: string) => exec(config, sql)
		yield* ensureMigrationsTable(config)
		const appliedVersions = yield* readAppliedVersions(config)

		const outcomes = yield* Effect.forEach(
			bundledMigrations,
			(migration): Effect.Effect<MigrationOutcome, ApplyFailure, HttpClient.HttpClient> => {
				const summary = { version: migration.version, description: migration.description }
				if (appliedVersions.has(migration.version))
					return Effect.succeed({ _tag: "skipped", migration: summary })
				// Expand backfills into day-window chunks so a single huge INSERT…SELECT
				// never holds one connection for minutes (which also trips port-forward /
				// proxy idle timeouts). Structural DDL stays 1:1.
				return expandMigrationToSteps(migration, config.database, execute).pipe(
					Effect.flatMap((steps) => applyMigrationSteps(steps, execute)),
					Effect.andThen(
						exec(config, recordMigrationSql(migration.version, migration.description)),
					),
					Effect.as<MigrationOutcome>({ _tag: "applied", migration: summary }),
					Effect.catch((error) =>
						migrationFailureIsSkippable(migration)
							? Effect.succeed<MigrationOutcome>({
									_tag: "skipped",
									migration: { ...summary, reason: errorMessage(error) },
								})
							: Effect.fail(error),
					),
				)
			},
		)

		yield* Effect.forEach(retiredViews, (view) => execute(dropRetiredViewSql(view)), { discard: true })

		const { appliedFeatures, skippedFeatures } = yield* reconcileSchemaFeatures({
			ensureBookkeeping: exec(config, createSchemaFeaturesTableSql).pipe(Effect.asVoid),
			readServerVersion: ping(config),
			readAppliedFeatureRevisions: readAppliedFeatureRevisions(config),
			execute,
			record: (feature) =>
				exec(config, recordFeatureSql(feature.id, feature.revision, feature.description)).pipe(
					Effect.asVoid,
				),
		})

		return {
			applied: Arr.flatMap(outcomes, (o) => (o._tag === "applied" ? [o.migration] : [])),
			skipped: Arr.flatMap(outcomes, (o) => (o._tag === "skipped" ? [o.migration] : [])),
			appliedFeatures,
			skippedFeatures,
		}
	})

/** The bookkeeping table does not exist yet: nothing has been applied. */
const isMissingTable = (error: ClickHouseFailure): boolean =>
	/UNKNOWN_TABLE|doesn't exist/i.test(error.message)

/**
 * Diff bundled vs already-applied versions without writing anything.
 */
export const pendingMigrations = (
	config: ClickHouseConfig,
): Effect.Effect<ReadonlyArray<MigrationSummary>, ClickHouseFailure, HttpClient.HttpClient> =>
	readAppliedVersions(config).pipe(
		Effect.catchIf(isMissingTable, () => Effect.succeed(new Set<number>())),
		Effect.map((applied) =>
			Arr.flatMap(bundledMigrations, (m) =>
				applied.has(m.version) ? [] : [{ version: m.version, description: m.description }],
			),
		),
	)

/**
 * Read-only reconciliation plan for performance features. An absent feature
 * bookkeeping table means every supported feature is pending.
 */
export const pendingSchemaFeatures = (
	config: ClickHouseConfig,
): Effect.Effect<ReadonlyArray<SchemaFeaturePlan>, ClickHouseFailure, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const serverVersion = yield* ping(config)
		const applied = yield* readAppliedFeatureRevisions(config).pipe(
			Effect.catchIf(isMissingTable, () => Effect.succeed(new Map<string, number>())),
		)
		const plans = yield* Effect.forEach(
			clickHouseSchemaFeatures,
			(
				feature,
			): Effect.Effect<ReadonlyArray<SchemaFeaturePlan>, ClickHouseFailure, HttpClient.HttpClient> => {
				if (!featureSupportedByVersion(feature, serverVersion))
					return Effect.succeed([
						{
							id: feature.id,
							description: feature.description,
							state: "unsupported",
							reason: `requires ClickHouse ${feature.minClickHouseVersion}+`,
							statements: [],
						},
					])
				if ((applied.get(feature.id) ?? 0) >= feature.revision) return Effect.succeed([])
				return sortingKeySatisfied(feature, (sql) => exec(config, sql)).pipe(
					Effect.map((satisfied) => [
						{
							id: feature.id,
							description: feature.description,
							state: "pending",
							...(satisfied && {
								reason: "sorting key already satisfies this feature; bookkeeping only",
							}),
							statements: satisfied ? [] : feature.statements,
						},
					]),
				)
			},
		)
		return Arr.flatten(plans)
	})

/**
 * Print every DDL statement that `applyMigrations` *would* run, without
 * executing anything. Useful for `--dry-run`. The bookkeeping INSERT is
 * elided (it's the same shape for every migration).
 */
export const dryRun = (
	config: ClickHouseConfig,
): Effect.Effect<
	ReadonlyArray<{ version: number; statements: ReadonlyArray<string> }>,
	ClickHouseFailure,
	HttpClient.HttpClient
> =>
	pendingMigrations(config).pipe(
		Effect.map((pending) => {
			const versions = new Set(Arr.map(pending, (m) => m.version))
			return Arr.flatMap(bundledMigrations, (migration) =>
				versions.has(migration.version)
					? [
							{
								version: migration.version,
								statements: Arr.map(migration.statements, (s) =>
									renderStatementFull(s, config.database),
								),
							},
						]
					: [],
			)
		}),
	)

export const listApplied = (
	config: ClickHouseConfig,
): Effect.Effect<ReadonlyArray<AppliedRow>, ClickHouseFailure, HttpClient.HttpClient> =>
	ensureMigrationsTable(config).pipe(
		Effect.andThen(exec(config, selectAppliedMigrationsSql)),
		Effect.map(parseAppliedRows),
	)

const ensureMigrationsTable = (config: ClickHouseConfig) =>
	exec(config, createSchemaMigrationsTableSql).pipe(Effect.asVoid)

const readAppliedVersions = (config: ClickHouseConfig) =>
	exec(config, selectAppliedVersionsSql).pipe(
		Effect.map((text) => new Set(Arr.map(parseVersionRows(text), (r) => r.version))),
	)

const readAppliedFeatureRevisions = (
	config: ClickHouseConfig,
): Effect.Effect<ReadonlyMap<string, number>, ClickHouseFailure, HttpClient.HttpClient> =>
	exec(config, selectFeatureRevisionsSql).pipe(
		Effect.map(
			(text) => new Map(Arr.map(parseFeatureRevisionRows(text), (row) => [row.id, row.revision])),
		),
	)

const normalizeExpression = (value: string): string =>
	Str.toLowerCase(Str.replace(/\s+/g, "")(Str.replace(/`/g, "")(value)))

/** The queries are ours and ask for JSONEachRow; a line that does not decode is skipped. */
const parseJsonEachRow =
	<S extends Schema.ConstraintDecoder<unknown>>(rowSchema: S) =>
	(text: string): ReadonlyArray<S["Type"]> => {
		const decodeRow = Schema.decodeUnknownOption(Schema.fromJsonString(rowSchema))
		return Arr.flatMap(Str.split("\n")(text), (line) => {
			const trimmed = Str.trim(line)
			return trimmed.length === 0 ? [] : Option.toArray(decodeRow(trimmed))
		})
	}

/** ClickHouse quotes UInt64 on the JSON wire; small counters arrive either way. */
const WireNumber = Schema.Union([Schema.Number, Schema.NumberFromString])

const parseAppliedRows = parseJsonEachRow(AppliedRow)
const parseVersionRows = parseJsonEachRow(Schema.Struct({ version: Schema.Number }))
const parseFeatureRevisionRows = parseJsonEachRow(Schema.Struct({ id: Schema.String, revision: WireNumber }))
const parseSortingKeyRows = parseJsonEachRow(
	Schema.Struct({ sorting_key: Schema.optionalKey(Schema.String) }),
)
