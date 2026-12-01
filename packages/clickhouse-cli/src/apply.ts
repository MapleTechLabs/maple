// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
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
	renderStatementFull,
	createSchemaFeaturesTableSql,
	createSchemaMigrationsTableSql,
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
import { Effect } from "effect"
import { exec, type ClickHouseConfig } from "./client"

/** The planner takes an Effect `exec`; this keeps the original rejection as the failure. */
const planExec =
	(execute: (sql: string) => Promise<string>) =>
	(sql: string): Effect.Effect<string, unknown> =>
		// oxlint-disable-next-line effecttsgo/unknown-in-effect-catch -- rethrown unchanged by runPromise
		Effect.tryPromise({ try: () => execute(sql), catch: (error) => error })

interface AppliedRow {
	readonly version: number
	readonly applied_at: string
	readonly description: string
}

/** All bundled migrations, in version order. */
export const bundledMigrations = clickHouseMigrations

export interface ApplyResult {
	readonly applied: ReadonlyArray<{ version: number; description: string }>
	readonly skipped: ReadonlyArray<{ version: number; description: string; reason?: string }>
	readonly appliedFeatures: ReadonlyArray<{ id: string; description: string }>
	readonly skippedFeatures: ReadonlyArray<{ id: string; description: string; reason: string }>
}

export interface SchemaFeaturePlan {
	readonly id: string
	readonly description: string
	readonly state: "pending" | "unsupported"
	readonly reason?: string
	readonly statements: ReadonlyArray<string>
}

interface ApplySchemaFeaturesOptions {
	readonly serverVersion: string
	readonly appliedFeatureRevisions: ReadonlyMap<string, number>
	readonly execute: (sql: string) => Promise<string>
	readonly record: (feature: (typeof clickHouseSchemaFeatures)[number]) => Promise<void>
}

interface ReconcileSchemaFeaturesOptions {
	readonly ensureBookkeeping: () => Promise<void>
	readonly readServerVersion: () => Promise<string>
	readonly readAppliedFeatureRevisions: () => Promise<ReadonlyMap<string, number>>
	readonly execute: ApplySchemaFeaturesOptions["execute"]
	readonly record: ApplySchemaFeaturesOptions["record"]
}

/**
 * Execute optional feature DDL against an injected adapter. A feature is
 * recorded only after every statement succeeds; failures remain retryable and
 * never invalidate already-applied correctness migrations.
 */
export async function applySchemaFeatures(
	options: ApplySchemaFeaturesOptions,
): Promise<Pick<ApplyResult, "appliedFeatures" | "skippedFeatures">> {
	const appliedFeatures: Array<{ id: string; description: string }> = []
	const skippedFeatures: Array<{ id: string; description: string; reason: string }> = []

	for (const feature of clickHouseSchemaFeatures) {
		if (!featureSupportedByVersion(feature, options.serverVersion)) {
			skippedFeatures.push({
				id: feature.id,
				description: feature.description,
				reason: `requires ClickHouse ${feature.minClickHouseVersion}+`,
			})
			continue
		}
		if ((options.appliedFeatureRevisions.get(feature.id) ?? 0) >= feature.revision) {
			skippedFeatures.push({
				id: feature.id,
				description: feature.description,
				reason: "already present",
			})
			continue
		}

		try {
			let satisfied = false
			if (feature.satisfiedBySortingKey) {
				const table = feature.satisfiedBySortingKey.table.replace(/'/g, "''")
				const result = await options.execute(
					`SELECT sorting_key FROM system.tables WHERE database = currentDatabase() AND name = '${table}' FORMAT JSONEachRow`,
				)
				const row = parseJsonEachRow<{ sorting_key?: string }>(result)[0]
				satisfied =
					normalizeExpression(row?.sorting_key ?? "") ===
					normalizeExpression(feature.satisfiedBySortingKey.expected)
			}
			if (!satisfied) {
				for (const statement of feature.statements) await options.execute(statement)
			}
			await options.record(feature)
			appliedFeatures.push({ id: feature.id, description: feature.description })
		} catch (error) {
			skippedFeatures.push({
				id: feature.id,
				description: feature.description,
				reason: error instanceof Error ? error.message : String(error),
			})
		}
	}

	return { appliedFeatures, skippedFeatures }
}

/**
 * Best-effort boundary around all optional feature bookkeeping and DDL.
 * Correctness migrations have already completed before this runs.
 */
export async function reconcileSchemaFeatures(
	options: ReconcileSchemaFeaturesOptions,
): Promise<Pick<ApplyResult, "appliedFeatures" | "skippedFeatures">> {
	try {
		await options.ensureBookkeeping()
		const serverVersion = await options.readServerVersion()
		const appliedFeatureRevisions = await options.readAppliedFeatureRevisions()
		return await applySchemaFeatures({
			serverVersion,
			appliedFeatureRevisions,
			execute: options.execute,
			record: options.record,
		})
	} catch (error) {
		return {
			appliedFeatures: [],
			skippedFeatures: [
				{
					id: "feature_reconciliation",
					description: "Reconcile optional schema features",
					reason: error instanceof Error ? error.message : String(error),
				},
			],
		}
	}
}

/**
 * Run a migration's planned steps in order. A step that fails inside a STOP/START MERGES pair
 * restarts merges first (`onFailure`); the step's own error is the one thrown. When the pair sets a
 * key column's DEFAULT, that DEFAULT is restored and checked first: if it cannot be confirmed,
 * merges stay stopped (a merge would store 0) and the error names the statements to run by hand.
 * A 0-row repair step runs the statements it decides on from the server's state.
 */
export async function applyMigrationSteps(
	steps: ReadonlyArray<ApplyStep>,
	execute: (sql: string) => Promise<string>,
): Promise<void> {
	for (const step of steps) {
		try {
			await (step.repair === undefined
				? execute(step.sql)
				: Effect.runPromise(runZeroKeyRepair(step.repair, planExec(execute))))
		} catch (error) {
			if (step.onFailure === undefined) throw error
			const restore = step.restoreBeforeRestart
			if (restore !== undefined && !(await restoreDefault(restore, execute))) {
				const message = error instanceof Error ? error.message : String(error)
				throw new Error(`${message}\n${restore.recovery}`, { cause: error })
			}
			// The step's error is what the apply reports; a failed restart is printed so it is not lost.
			await execute(step.onFailure).catch((restartError: unknown) => {
				const detail = restartError instanceof Error ? restartError.message : String(restartError)
				process.stderr.write(`warning: restarting merges failed (${step.onFailure}): ${detail}\n`)
				return ""
			})
			throw error
		}
	}
}

/** Sets the DEFAULT again, then reads it back; any failure leaves it unconfirmed. */
async function restoreDefault(
	restore: RestoreDefault,
	execute: (sql: string) => Promise<string>,
): Promise<boolean> {
	const warn = (what: string, sql: string) => (error: unknown) => {
		const detail = error instanceof Error ? error.message : String(error)
		process.stderr.write(`warning: ${what} failed (${sql}): ${detail}\n`)
		return undefined
	}
	await execute(restore.sql).catch(warn("restoring the key column DEFAULT", restore.sql))
	const response = await execute(restore.verifySql).catch(
		warn("reading back the key column DEFAULT", restore.verifySql),
	)
	return response !== undefined && defaultRestored(restore, response)
}

/**
 * Apply any unapplied migrations to the target server. Already-applied
 * migrations are skipped. Returns a summary so the caller can render a
 * sensible CLI report.
 */
export async function applyMigrations(config: ClickHouseConfig): Promise<ApplyResult> {
	await ensureMigrationsTable(config)
	const appliedVersions = await readAppliedVersions(config)

	const applied: Array<{ version: number; description: string }> = []
	const skipped: Array<{ version: number; description: string; reason?: string }> = []

	for (const migration of bundledMigrations) {
		if (appliedVersions.has(migration.version)) {
			skipped.push({ version: migration.version, description: migration.description })
			continue
		}
		try {
			// Expand backfills into day-window chunks so a single huge INSERT…SELECT
			// never holds one connection for minutes (which also trips port-forward /
			// proxy idle timeouts). Structural DDL stays 1:1.
			const steps = await Effect.runPromise(
				expandMigrationToSteps(
					migration,
					config.database,
					planExec((sql) => exec(config, sql)),
				),
			)
			await applyMigrationSteps(steps, (sql) => exec(config, sql))
			await recordMigration(config, migration.version, migration.description)
			applied.push({ version: migration.version, description: migration.description })
		} catch (error) {
			if (!migrationFailureIsSkippable(migration)) throw error
			skipped.push({
				version: migration.version,
				description: migration.description,
				reason: error instanceof Error ? error.message : String(error),
			})
		}
	}

	const { appliedFeatures, skippedFeatures } = await reconcileSchemaFeatures({
		ensureBookkeeping: () => ensureFeaturesTable(config),
		readServerVersion: () =>
			exec(config, "SELECT version() FORMAT TabSeparated").then((value) => value.trim()),
		readAppliedFeatureRevisions: () => readAppliedFeatureRevisions(config),
		execute: (sql) => exec(config, sql),
		record: (feature) => recordFeature(config, feature.id, feature.revision, feature.description),
	})

	return { applied, skipped, appliedFeatures, skippedFeatures }
}

/**
 * Diff bundled vs already-applied versions without writing anything.
 */
export async function pendingMigrations(
	config: ClickHouseConfig,
): Promise<ReadonlyArray<{ version: number; description: string }>> {
	const applied = await readAppliedVersions(config).catch((err: unknown) => {
		// If the bookkeeping table doesn't exist, NO migrations have been
		// applied yet: every bundled one is pending.
		if (err instanceof Error && /UNKNOWN_TABLE|doesn't exist/i.test(err.message)) {
			return new Set<number>()
		}
		throw err
	})
	return bundledMigrations
		.filter((m) => !applied.has(m.version))
		.map((m) => ({ version: m.version, description: m.description }))
}

/**
 * Read-only reconciliation plan for performance features. An absent feature
 * bookkeeping table means every supported feature is pending.
 */
export async function pendingSchemaFeatures(
	config: ClickHouseConfig,
): Promise<ReadonlyArray<SchemaFeaturePlan>> {
	const serverVersion = (await exec(config, "SELECT version() FORMAT TabSeparated")).trim()
	const applied = await readAppliedFeatureRevisions(config).catch((err: unknown) => {
		if (err instanceof Error && /UNKNOWN_TABLE|doesn't exist/i.test(err.message)) {
			return new Map<string, number>()
		}
		throw err
	})
	const plan: SchemaFeaturePlan[] = []

	for (const feature of clickHouseSchemaFeatures) {
		if (!featureSupportedByVersion(feature, serverVersion)) {
			plan.push({
				id: feature.id,
				description: feature.description,
				state: "unsupported",
				reason: `requires ClickHouse ${feature.minClickHouseVersion}+`,
				statements: [],
			})
			continue
		}
		if ((applied.get(feature.id) ?? 0) >= feature.revision) continue

		let satisfied = false
		if (feature.satisfiedBySortingKey) {
			const table = feature.satisfiedBySortingKey.table.replace(/'/g, "''")
			const result = await exec(
				config,
				`SELECT sorting_key FROM system.tables WHERE database = currentDatabase() AND name = '${table}' FORMAT JSONEachRow`,
			)
			const row = parseJsonEachRow<{ sorting_key?: string }>(result)[0]
			satisfied =
				normalizeExpression(row?.sorting_key ?? "") ===
				normalizeExpression(feature.satisfiedBySortingKey.expected)
		}
		plan.push({
			id: feature.id,
			description: feature.description,
			state: "pending",
			reason: satisfied ? "sorting key already satisfies this feature; bookkeeping only" : undefined,
			statements: satisfied ? [] : feature.statements,
		})
	}

	return plan
}

/**
 * Print every DDL statement that `applyMigrations` *would* run, without
 * executing anything. Useful for `--dry-run`. The bookkeeping INSERT is
 * elided (it's the same shape for every migration).
 */
export async function dryRun(
	config: ClickHouseConfig,
): Promise<ReadonlyArray<{ version: number; statements: ReadonlyArray<string> }>> {
	const pending = new Set((await pendingMigrations(config)).map((m) => m.version))
	const out: Array<{ version: number; statements: ReadonlyArray<string> }> = []
	for (const migration of bundledMigrations) {
		if (!pending.has(migration.version)) continue
		out.push({
			version: migration.version,
			statements: migration.statements.map((s) => renderStatementFull(s, config.database)),
		})
	}
	return out
}

export async function listApplied(config: ClickHouseConfig): Promise<ReadonlyArray<AppliedRow>> {
	await ensureMigrationsTable(config)
	const text = await exec(config, selectAppliedMigrationsSql)
	return parseJsonEachRow<AppliedRow>(text)
}

async function ensureMigrationsTable(config: ClickHouseConfig): Promise<void> {
	await exec(config, createSchemaMigrationsTableSql)
}

async function ensureFeaturesTable(config: ClickHouseConfig): Promise<void> {
	await exec(config, createSchemaFeaturesTableSql)
}

async function readAppliedVersions(config: ClickHouseConfig): Promise<Set<number>> {
	const text = await exec(config, selectAppliedVersionsSql)
	const rows = parseJsonEachRow<{ version: number }>(text)
	return new Set(rows.map((r) => r.version))
}

async function recordMigration(
	config: ClickHouseConfig,
	version: number,
	description: string,
): Promise<void> {
	await exec(config, recordMigrationSql(version, description))
}

async function readAppliedFeatureRevisions(config: ClickHouseConfig): Promise<Map<string, number>> {
	const text = await exec(config, selectFeatureRevisionsSql)
	return new Map(
		parseJsonEachRow<{ id: string; revision: number | string }>(text).map((row) => [
			row.id,
			Number(row.revision),
		]),
	)
}

async function recordFeature(
	config: ClickHouseConfig,
	id: string,
	revision: number,
	description: string,
): Promise<void> {
	await exec(config, recordFeatureSql(id, revision, description))
}

const normalizeExpression = (value: string): string =>
	value.replace(/`/g, "").replace(/\s+/g, "").toLowerCase()

function parseJsonEachRow<T>(text: string): ReadonlyArray<T> {
	const out: T[] = []
	for (const line of text.split("\n")) {
		const trimmed = line.trim()
		if (trimmed.length === 0) continue
		try {
			out.push(JSON.parse(trimmed) as T)
		} catch {
			// best-effort; the response is from us-controlled queries
		}
	}
	return out
}
