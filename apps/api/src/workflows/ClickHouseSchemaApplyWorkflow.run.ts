/**
 * Schema-apply workflow body, run by the alchemy Workflow class in
 * `./ClickHouseSchemaApplyWorkflow.ts`, which provides `Database` over one
 * Postgres connection per run and the run's own telemetry.
 *
 * Runs Maple's ClickHouse migrations against a customer's BYO cluster, splitting
 * each backfill into day-window chunks (one durable step each) so no single
 * statement exceeds the Worker subrequest budget. Mirrors the bookkeeping in
 * `OrgClickHouseSettingsService`/`@maple/clickhouse-cli` (`_maple_schema_migrations`)
 * and writes UI progress to `org_clickhouse_schema_apply_runs`.
 *
 * Clocks are read inside steps only: the body replays, and a clock read there
 * would differ on every replay.
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgClickHouseSchemaApplyRuns, OrgClickHouseSettings } from "@maple/db/tables"
import {
	clickHouseSchemaVersion,
	clickHouseSchemaFeatures,
	computeSchemaDiff,
	expandMigrationToSteps,
	extractColumnDefinition,
	featureSupportedByVersion,
	migrations as clickHouseMigrations,
	migrationFailureIsSkippable,
	parseEmittedStatement,
	performanceOnlySearchColumns,
	qualifyStatementForDatabase,
	quoteClickHouseIdentifier,
	quoteClickHouseString,
	recordFeatureSql,
	recordMigrationSql,
	selectAppliedVersionsSql,
	selectFeatureRevisionsSql,
	sortingKeyMigrationColumns,
	createSchemaFeaturesTableSql,
	defaultRestored,
	runZeroKeyRepair,
	createSchemaMigrationsTableSql,
	type ActualTable,
	type ApplyStep,
	type DesiredTable,
} from "@maple/domain/clickhouse"
import { OrgId } from "@maple/domain/http"
import * as Cloudflare from "@alchemy.run/cloudflare"
import {
	Cause,
	Clock,
	Config,
	Duration,
	Effect,
	Option,
	Predicate,
	Redacted,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import { EdgeCacheService } from "@maple/cache"
import { EdgeCacheServiceLive } from "@maple/backend/platform/CacheBackendLive"
import { Database, type DatabaseApi, type DatabaseError } from "@maple/backend/platform/DatabaseLive"
import {
	CLICKHOUSE_MAX_RESPONSE_BYTES,
	invalidateOrgRuntimeConfigMemo,
	ORG_CH_CONFIG_CACHE_BUCKET,
	resolveClickHouseAccessHeaders,
	validateClickHouseCredentialTransport,
} from "@maple/backend/services/org/OrgClickHouseSettingsService"
import { durableStep, type DurableStepConfig } from "@maple/backend/platform/durable-step"
import {
	DECRYPTION_KEYS_ENV,
	openSecret,
	parseSecretKeyring,
	PRIMARY_KEY_ENV,
	type SecretKeyring,
} from "@maple/backend/platform/SecretBox"
import { clickHouseAccessSecretSlot, clickHousePasswordSlot } from "@maple/backend/platform/secret-slots"
import { transitionRow } from "@maple/backend/platform/transition-row"
import { readTextPrefix, readTextWithin } from "@maple/backend/services/auth/external-url"

/**
 * Bust the cached runtime config after the workflow writes to
 * `org_clickhouse_settings` (it stamps `schema_version`, part of the cached
 * projection).
 *
 * Both tiers. The memo call is isolate-local and therefore almost decorative
 * here — the workflow runs in its own isolate, so it clears a memo no API
 * request will ever read — but the shared edge-cache entry is the one that
 * matters: it is what every API isolate reads on a memo miss, and at a 6h TTL
 * it would otherwise hand back the pre-apply `schema_version` (and so a wrong
 * `maple.clickhouse.schema_drift`) for the rest of the day.
 *
 * Best-effort by design: `invalidate` already swallows backend failures, and
 * `Effect.ignore` covers the case where this isolate has no Cache API at all.
 * A missed eviction costs an annotation, never a routing decision.
 */
const bustRuntimeConfigCache = (orgId: OrgId): Effect.Effect<void> =>
	Effect.gen(function* () {
		invalidateOrgRuntimeConfigMemo(orgId)
		const cache = yield* EdgeCacheService
		yield* cache.invalidate({ bucket: ORG_CH_CONFIG_CACHE_BUCKET, key: orgId })
	}).pipe(
		// The workflow isolate has no application runtime to own this cache layer.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(EdgeCacheServiceLive),
		Effect.ignore,
	)

export interface SchemaApplyWorkflowPayload {
	readonly orgId: string
	/** The claim's run id (`workflow_instance_id`); every progress write is fenced on it. */
	readonly runId: string
}

export interface SchemaApplyWorkflowResult {
	readonly status: "succeeded" | "superseded"
	readonly appliedVersions: ReadonlyArray<number>
}

/** The secrets the run needs, resolved by the `ConfigProvider` the Workflow class builds on the env. */

interface LoadOptionalFeatureStateOptions<E, R> {
	readonly ensureBookkeeping: Effect.Effect<void, E, R>
	readonly readServerVersion: Effect.Effect<string, E, R>
	readonly readAppliedFeatureRevisions: Effect.Effect<ReadonlyMap<string, number>, E, R>
}

export type OptionalFeatureState =
	| {
			readonly available: true
			readonly serverVersion: string
			readonly appliedFeatureRevisions: ReadonlyMap<string, number>
	  }
	| { readonly available: false; readonly reason: string }

/**
 * A durable step that failed has spent its retries, as a typed failure or a
 * terminal defect, so the reason is read off the whole cause.
 */
const causeMessage = (cause: Cause.Cause<unknown>): string => {
	const error = Cause.squash(cause)
	return error instanceof Error ? error.message : String(error)
}

/** The run stopped owning the cluster: interrupted (it replays) or superseded by a newer run. */
const runWasLost = <E>(cause: Cause.Cause<E>): boolean =>
	Cause.hasInterrupts(cause) ||
	Arr.some(
		cause.reasons,
		(reason) =>
			Cause.isFailReason(reason) &&
			Predicate.isTagged(reason.error, "@maple/api/workflows/SchemaApplyRunSupersededError"),
	)

/** An optional step may be skipped, but a lost fence must still stop the run. */
const isSkippable = <E>(cause: Cause.Cause<E>): boolean => !runWasLost(cause)

/**
 * Optional feature metadata must never decide whether the correctness schema
 * is ready for ingest. Keeping this boundary explicit also makes the workflow
 * policy testable without a live durable-workflow runtime.
 */
export const loadOptionalFeatureState = <E, R>(
	options: LoadOptionalFeatureStateOptions<E, R>,
): Effect.Effect<OptionalFeatureState, never, R> =>
	Effect.gen(function* () {
		yield* options.ensureBookkeeping
		const serverVersion = yield* options.readServerVersion
		const appliedFeatureRevisions = yield* options.readAppliedFeatureRevisions
		const state: OptionalFeatureState = { available: true, serverVersion, appliedFeatureRevisions }
		return state
	}).pipe(
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.succeed<OptionalFeatureState>({ available: false, reason: causeMessage(cause) }),
		),
	)

const STEP: DurableStepConfig = { retries: { limit: 5, delay: "2 seconds", backoff: "exponential" } }
const CLICKHOUSE_REQUEST_TIMEOUT = "60 seconds"
/** Long-running DDL and backfill chunks run under `withRunHeartbeat`; keep their HTTP deadline sized for the durable step budget rather than cutting off legitimate backfills at 60s. */
const CLICKHOUSE_DDL_TIMEOUT = "10 minutes"

interface ChConfig {
	readonly url: string
	readonly user: string
	readonly password: string
	readonly database: string
	readonly headers?: Readonly<Record<string, string>>
}

/** A ClickHouse HTTP call that did not return 2xx; `status` is absent when the request never completed. */
export class ClickHouseExecError extends Schema.TaggedError<ClickHouseExecError>()(
	"@maple/api/workflows/ClickHouseExecError",
	{ status: Schema.optionalKey(Schema.Number), message: Schema.String },
) {}

const toClickHouseExecError = (cause: unknown): ClickHouseExecError =>
	Schema.is(ClickHouseExecError)(cause)
		? cause
		: new ClickHouseExecError({ message: cause instanceof Error ? cause.message : String(cause) })

const CLICKHOUSE_ERROR_PREFIX_BYTES = 16 * 1024

/** The one ClickHouse HTTP implementation; redirects are refused, never followed. */
export const execClickHouse = (
	cfg: ChConfig,
	sql: string,
	timeout: Duration.Input = CLICKHOUSE_REQUEST_TIMEOUT,
): Effect.Effect<string, ClickHouseExecError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const client = yield* HttpClient.HttpClient
		const url = `${Str.replace(/\/$/, "")(cfg.url)}/?database=${encodeURIComponent(cfg.database)}`
		const base = HttpClientRequest.post(url, {
			headers: {
				"Content-Type": "text/plain",
				"X-ClickHouse-User": cfg.user,
				"X-ClickHouse-Database": cfg.database,
				...cfg.headers,
			},
		}).pipe(HttpClientRequest.bodyText(sql))
		const request =
			cfg.password.length > 0
				? HttpClientRequest.setHeader(base, "X-ClickHouse-Key", cfg.password)
				: base
		// The timeout covers the initial response and reading the body separately (up to 2x `timeout`,
		// e.g. 2x `CLICKHOUSE_DDL_TIMEOUT` for DDL/planning calls) so neither phase can hang unbounded.
		const response = yield* client
			.execute(request)
			.pipe(
				Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
				Effect.timeout(timeout),
			)
		if (response.status >= 300 && response.status < 400) {
			return yield* new ClickHouseExecError({
				status: response.status,
				message: `ClickHouse redirect responses are not allowed (${response.status})`,
			})
		}
		if (response.status < 200 || response.status >= 300) {
			const { text } = yield* readTextPrefix(response, CLICKHOUSE_ERROR_PREFIX_BYTES).pipe(
				Effect.catchReason("HttpClientError", "EmptyBodyError", () =>
					Effect.succeed({ text: "", truncated: false }),
				),
				Effect.timeout(timeout),
			)
			return yield* new ClickHouseExecError({
				status: response.status,
				message: `ClickHouse ${response.status}: ${Str.slice(0, 500)(Str.split("\n")(text)[0])}`,
			})
		}
		return yield* readTextWithin(response, CLICKHOUSE_MAX_RESPONSE_BYTES).pipe(
			Effect.catchReason("HttpClientError", "EmptyBodyError", () => Effect.succeed("")),
			Effect.timeout(timeout),
		)
	}).pipe(
		Effect.catchTags({
			"@maple/safe-fetch/ResponseTooLargeError": (error) => Effect.fail(toClickHouseExecError(error)),
			HttpClientError: (error) => Effect.fail(toClickHouseExecError(error)),
			TimeoutError: (error) => Effect.fail(toClickHouseExecError(error)),
		}),
	)

const planMigrationSteps = (
	cfg: ChConfig,
	migration: (typeof clickHouseMigrations)[number],
): Effect.Effect<ReadonlyArray<ApplyStep>, ClickHouseExecError, HttpClient.HttpClient> =>
	expandMigrationToSteps(migration, cfg.database, (sql) => execClickHouse(cfg, sql, CLICKHOUSE_DDL_TIMEOUT))

/**
 * The queries are ours and ask for JSONEachRow, so a line that does not decode
 * is a warning or a blank the server interleaved — skip it.
 */
const parseJsonEachRow = <S extends Schema.ConstraintDecoder<unknown>>(rowSchema: S) => {
	const decodeRow = Schema.decodeUnknownOption(Schema.fromJsonString(rowSchema))
	return (text: string): ReadonlyArray<S["Type"]> => {
		const out: Array<S["Type"]> = []
		for (const line of Str.split("\n")(text)) {
			const trimmed = Str.trim(line)
			if (trimmed.length === 0) continue
			const row = decodeRow(trimmed)
			if (Option.isSome(row)) out.push(row.value)
		}
		return out
	}
}

/** ClickHouse quotes UInt64 on the JSON wire; small counters arrive either way. */
const WireNumber = Schema.Union([Schema.Number, Schema.NumberFromString])

const parseVersionRows = parseJsonEachRow(Schema.Struct({ version: WireNumber }))
const parseFeatureRevisionRows = parseJsonEachRow(Schema.Struct({ id: Schema.String, revision: WireNumber }))
const parseTableRows = parseJsonEachRow(Schema.Struct({ name: Schema.String, engine: Schema.String }))
const parseColumnRows = parseJsonEachRow(
	Schema.Struct({ table: Schema.String, name: Schema.String, type: Schema.String }),
)
const parseSortingKeyRows = parseJsonEachRow(
	Schema.Struct({ sorting_key: Schema.optionalKey(Schema.String) }),
)

const ensureMigrationsTable = (cfg: ChConfig) =>
	execClickHouse(cfg, createSchemaMigrationsTableSql).pipe(Effect.asVoid)

const ensureFeaturesTable = (cfg: ChConfig) =>
	execClickHouse(cfg, createSchemaFeaturesTableSql).pipe(Effect.asVoid)

const readAppliedVersions = (
	cfg: ChConfig,
): Effect.Effect<ReadonlyArray<number>, ClickHouseExecError, HttpClient.HttpClient> =>
	execClickHouse(cfg, selectAppliedVersionsSql).pipe(
		Effect.map((text) => [...new Set(Arr.map(parseVersionRows(text), (r) => r.version))]),
	)

const recordVersion = (cfg: ChConfig, version: number, description: string) =>
	execClickHouse(cfg, recordMigrationSql(version, description)).pipe(Effect.asVoid)

/** Entries rather than a Map: a step's value must survive Cloudflare's JSON persistence. */
const readAppliedFeatureRevisions = (
	cfg: ChConfig,
): Effect.Effect<ReadonlyArray<readonly [string, number]>, ClickHouseExecError, HttpClient.HttpClient> =>
	execClickHouse(cfg, selectFeatureRevisionsSql).pipe(
		Effect.map((text) =>
			Arr.map(parseFeatureRevisionRows(text), (row) => [row.id, row.revision] as const),
		),
	)

const recordFeature = (cfg: ChConfig, id: string, revision: number, description: string) =>
	execClickHouse(cfg, recordFeatureSql(id, revision, description)).pipe(Effect.asVoid)

const normalizeExpression = (value: string): string =>
	Str.toLowerCase(Str.replace(/\s+/g, "")(Str.replace(/`/g, "")(value)))

/** The Workflow was started with an `orgId` that is not one. */
export class SchemaApplyPayloadError extends Schema.TaggedError<SchemaApplyPayloadError>()(
	"@maple/api/workflows/SchemaApplyPayloadError",
	{ message: Schema.String, rawOrgId: Schema.String },
) {}

/** A newer applySchema reclaimed the org's run row, so this instance stops writing and migrating. */
export class SchemaApplyRunSupersededError extends Schema.TaggedError<SchemaApplyRunSupersededError>()(
	"@maple/api/workflows/SchemaApplyRunSupersededError",
	{ message: Schema.String, orgId: OrgId, runId: Schema.String },
) {}

/** A settings row that cannot be turned into a usable ClickHouse target. */
export class SchemaApplyConfigError extends Schema.TaggedError<SchemaApplyConfigError>()(
	"@maple/api/workflows/SchemaApplyConfigError",
	{ message: Schema.String },
) {}

const loadConfig = (
	database: DatabaseApi,
	orgId: OrgId,
	keyring: SecretKeyring,
): Effect.Effect<ChConfig, SchemaApplyConfigError | DatabaseError> =>
	Effect.gen(function* () {
		const rows = yield* database.execute((db) =>
			db.run(
				PG.from(OrgClickHouseSettings)
					.select()
					.where(($) => [$.orgId.eq(orgId)])
					.limit(1),
			),
		)
		const row = rows[0]
		if (row === undefined) {
			return yield* new SchemaApplyConfigError({
				message: `No ClickHouse settings configured for org ${orgId}`,
			})
		}
		const password =
			row.chPasswordCiphertext && row.chPasswordIv && row.chPasswordTag
				? yield* openSecret(
						keyring,
						clickHousePasswordSlot,
						{ orgId: row.orgId, chUrl: row.chUrl },
						{
							ciphertext: row.chPasswordCiphertext,
							iv: row.chPasswordIv,
							tag: row.chPasswordTag,
						},
						(message) =>
							new SchemaApplyConfigError({
								message: `Stored ClickHouse password could not be decrypted: ${message}`,
							}),
					)
				: ""
		const accessClientSecret =
			row.accessClientSecretCiphertext && row.accessClientSecretIv && row.accessClientSecretTag
				? yield* openSecret(
						keyring,
						clickHouseAccessSecretSlot,
						{ orgId: row.orgId, chUrl: row.chUrl },
						{
							ciphertext: row.accessClientSecretCiphertext,
							iv: row.accessClientSecretIv,
							tag: row.accessClientSecretTag,
						},
						(message) =>
							new SchemaApplyConfigError({
								message: `Stored ClickHouse Access secret could not be decrypted: ${message}`,
							}),
					)
				: ""
		const hasAccessCredentials = (row.accessClientId ?? "").length > 0 && accessClientSecret.length > 0
		yield* validateClickHouseCredentialTransport(row.chUrl, password, hasAccessCredentials).pipe(
			Effect.mapError((error) => new SchemaApplyConfigError({ message: error.message })),
		)
		const envAccessClientId = yield* Config.option(Config.String("CLICKHOUSE_ACCESS_CLIENT_ID")).pipe(
			Effect.orElseSucceed(() => Option.none<string>()),
		)
		const envAccessClientSecret = yield* Config.option(
			Config.Redacted("CLICKHOUSE_ACCESS_CLIENT_SECRET"),
		).pipe(Effect.orElseSucceed(() => Option.none<Redacted.Redacted>()))
		const headers = resolveClickHouseAccessHeaders(
			hasAccessCredentials ? { accessClientId: row.accessClientId, accessClientSecret } : {},
			{
				CLICKHOUSE_ACCESS_CLIENT_ID: envAccessClientId,
				CLICKHOUSE_ACCESS_CLIENT_SECRET: envAccessClientSecret,
			},
			row.chUrl,
		)
		return {
			url: row.chUrl,
			user: row.chUser,
			password,
			database: row.chDatabase,
			...(headers !== undefined ? { headers } : undefined),
		}
	})

type RunPatch = Partial<{
	status: "queued" | "running" | "succeeded" | "failed"
	phase: string | null
	currentMigration: number | null
	stepsTotal: number | null
	stepsDone: number | null
	appliedVersions: ReadonlyArray<number> | null
	skipped: unknown
	errorMessage: string | null
	startedAt: number | null
	finishedAt: number | null
}>

type RunStatus = "queued" | "running" | "succeeded" | "failed"

/** The run row this instance owns: the org's row while it still carries the claim's run id. */
export interface RunFence {
	readonly database: DatabaseApi
	readonly orgId: OrgId
	readonly runId: string
}

/**
 * Stamps `updatedAt` from the clock, so it only ever runs inside a step (or on the failure path).
 * Fenced on the run id and a live status: a reclaimed or settled run fails it as superseded.
 */
const updateRun = (fence: RunFence, patch: RunPatch) =>
	Effect.gen(function* () {
		const now = yield* Clock.currentTimeMillis
		yield* transitionRow<RunStatus, { readonly orgId: OrgId }, DatabaseError, never>(
			{
				table: "org_clickhouse_schema_apply_runs",
				id: fence.orgId,
				from: ["queued", "running"],
				to: patch.status ?? "running",
			},
			(from) =>
				fence.database.execute((db) =>
					db.run(
						PG.update(OrgClickHouseSchemaApplyRuns)
							.set({ ...patch, updatedAt: now })
							.where(($) => [
								$.orgId.eq(fence.orgId),
								$.workflowInstanceId.eq(fence.runId),
								$.status.in_(...from),
							])
							.returning("orgId"),
					),
				),
		)
	}).pipe(
		Effect.catchTag("@maple/backend/TransitionConflictError", (conflict) =>
			Effect.fail(
				new SchemaApplyRunSupersededError({
					message: conflict.message,
					orgId: fence.orgId,
					runId: fence.runId,
				}),
			),
		),
	)

/** Under the 30 minute staleness window the service reclaims a silent run after. */
const RUN_HEARTBEAT = "5 minutes"

/**
 * Runs one long statement (a backfill chunk) while touching the run row, so a live run never
 * reads as stale. Losing the fence abandons the request (the server may still finish it).
 */
export const withRunHeartbeat = <A, E, R>(fence: RunFence, statement: Effect.Effect<A, E, R>) =>
	Effect.raceFirst(
		statement,
		Effect.sleep(RUN_HEARTBEAT).pipe(
			Effect.andThen(
				updateRun(fence, {}).pipe(
					Effect.catchTag("@maple/backend/lib/DatabaseError", (error) =>
						Effect.logWarning("Schema apply heartbeat failed", error.message),
					),
				),
			),
			Effect.forever,
		),
	)

/** Claims the step for this run, then runs its statement under the heartbeat. */
const fencedExec = (fence: RunFence, cfg: ChConfig, patch: RunPatch, sql: string) =>
	updateRun(fence, patch).pipe(
		Effect.andThen(withRunHeartbeat(fence, execClickHouse(cfg, sql, CLICKHOUSE_DDL_TIMEOUT))),
	)

/**
 * A planned step's statement, or for a 0-row repair each statement it decides on from the cluster's
 * state as it runs. The repair is safe to rerun from any point, so a replayed durable step resumes it.
 */
export const execPlannedStep = <E, R>(
	step: Pick<ApplyStep, "sql" | "repair">,
	exec: (sql: string) => Effect.Effect<string, E, R>,
): Effect.Effect<string, E, R> => {
	const repair = step.repair
	if (repair === undefined) return exec(step.sql)
	// A statement's own failure (a superseded run included) is what the step fails with.
	return runZeroKeyRepair(repair, exec).pipe(Effect.as(""))
}

const parseDesiredTables = (): ReadonlyArray<DesiredTable> => {
	const out: DesiredTable[] = []
	for (const stmt of clickHouseMigrations[0]?.statements ?? []) {
		if (typeof stmt !== "string") continue
		const parsed = parseEmittedStatement(stmt)
		if (!parsed) continue
		out.push({
			name: parsed.name,
			kind: parsed.kind,
			columns:
				parsed.kind === "table"
					? Arr.filter(
							parsed.columns,
							(column) => !performanceOnlySearchColumns.has(`${parsed.name}.${column.name}`),
						)
					: [],
			createStatement: stmt,
		})
	}
	return out
}

const fetchActualSchema = (
	cfg: ChConfig,
): Effect.Effect<Map<string, ActualTable>, ClickHouseExecError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const dbLit = quoteClickHouseString(cfg.database)
		const tablesBody = yield* execClickHouse(
			cfg,
			`SELECT name, engine FROM system.tables WHERE database = ${dbLit} FORMAT JSONEachRow`,
		)
		const tableRows = parseTableRows(tablesBody)
		const columnsBody = yield* execClickHouse(
			cfg,
			`SELECT table, name, type FROM system.columns WHERE database = ${dbLit} FORMAT JSONEachRow`,
		)
		const columnRows = parseColumnRows(columnsBody)
		const colsByTable = new Map<string, Array<{ name: string; type: string }>>()
		for (const r of columnRows) {
			const list = colsByTable.get(r.table) ?? []
			list.push({ name: r.name, type: r.type })
			colsByTable.set(r.table, list)
		}
		const result = new Map<string, ActualTable>()
		for (const t of tableRows) {
			result.set(t.name, {
				name: t.name,
				kind: t.engine === "MaterializedView" ? "materialized_view" : "table",
				columns: colsByTable.get(t.name) ?? [],
			})
		}
		return result
	})

/**
 * The snapshot pass's DDL: create each missing object and add each missing column. A column a
 * migration adds to a sorting key is left to it (`sortingKeyMigrationColumns`), since an existing
 * column can no longer join the key.
 */
export const snapshotDiffStatements = (
	desired: ReadonlyArray<DesiredTable>,
	actual: ReadonlyMap<string, ActualTable>,
	database: string,
): ReadonlyArray<string> => {
	const desiredByName = new Map(Arr.map(desired, (t) => [t.name, t]))
	return Arr.flatMap(computeSchemaDiff({ tables: desired }, actual), (entry) => {
		const table = desiredByName.get(entry.name)
		if (!table) return []
		if (entry.status === "missing") {
			return [qualifyStatementForDatabase(table.createStatement, database)]
		}
		if (entry.status !== "drifted" || entry.kind !== "table") return []
		const missing = Arr.filter(
			entry.columnDrifts,
			(drift) =>
				drift.kind === "missing" && !sortingKeyMigrationColumns.has(`${entry.name}.${drift.column}`),
		)
		return Arr.flatMap(missing, (drift) => {
			const colDef = extractColumnDefinition(table.createStatement, drift.column)
			return colDef
				? [
						`ALTER TABLE ${quoteClickHouseIdentifier(database)}.${quoteClickHouseIdentifier(entry.name)} ADD COLUMN IF NOT EXISTS ${colDef}`,
					]
				: []
		})
	})
}

const reconcileSchemaSnapshot = (
	cfg: ChConfig,
): Effect.Effect<void, ClickHouseExecError, HttpClient.HttpClient> =>
	Effect.gen(function* () {
		const actual = yield* fetchActualSchema(cfg)
		const statements = snapshotDiffStatements(parseDesiredTables(), actual, cfg.database)
		yield* Effect.forEach(statements, (statement) => execClickHouse(cfg, statement), {
			discard: true,
		})
	})

/** A failed step left merges stopped because its key column's DEFAULT could not be restored. */
export class SchemaApplyMergesLeftStoppedError extends Schema.TaggedError<SchemaApplyMergesLeftStoppedError>()(
	"@maple/api/workflows/SchemaApplyMergesLeftStoppedError",
	{ message: Schema.String },
) {}

/** What a planned step's failure cleanup runs, each through the run fence. */
export type MergeCleanupStep = "restore-default" | "verify-default" | "restart-merges"

/**
 * Runs one planned step. When it fails inside a STOP/START MERGES pair, merges restart first and the
 * step's own failure is what the run reports. A pair that sets a key column's DEFAULT has it set
 * again and read back first; unconfirmed, merges stay stopped (a merge would store 0) and the run
 * fails with the step's message and the statements to run by hand. Skipped when the run was lost:
 * an interrupted run replays the step with merges still stopped, and a superseded one must not
 * restart merges a newer run may have stopped. `cleanup` goes through the run fence for the same reason.
 */
export const runPlannedStep = <A, E, R, E2, R2>(
	step: Pick<ApplyStep, "onFailure" | "restoreBeforeRestart">,
	run: Effect.Effect<A, E, R>,
	cleanup: (label: MergeCleanupStep, sql: string) => Effect.Effect<string, E2, R2>,
): Effect.Effect<A, E | SchemaApplyMergesLeftStoppedError, R | R2> => {
	const restart = step.onFailure
	if (restart === undefined) return run
	const restore = step.restoreBeforeRestart
	const confirmed =
		restore === undefined
			? Effect.succeed(true)
			: Effect.exit(cleanup("restore-default", restore.sql)).pipe(
					Effect.andThen(cleanup("verify-default", restore.verifySql)),
					Effect.map((response) => defaultRestored(restore, response)),
					Effect.catchCause((cause) =>
						Effect.logError("[schema-apply] could not confirm the restored DEFAULT").pipe(
							Effect.annotateLogs({
								"maple.clickhouse.restore_sql": restore.sql,
								"maple.clickhouse.restore_error": causeMessage(cause),
							}),
							Effect.as(false),
						),
					),
				)
	return run.pipe(
		Effect.catchCauseIf(
			(cause) => !runWasLost(cause),
			(cause) =>
				Effect.flatMap(
					confirmed,
					(restored): Effect.Effect<never, E | SchemaApplyMergesLeftStoppedError, R2> =>
						restored
							? Effect.exit(
									cleanup("restart-merges", restart).pipe(
										// The step's failure is what the run reports; a failed restart is logged so it is not lost.
										Effect.tapCause((restartCause) =>
											Effect.logError(
												"Restarting merges after a failed schema step failed",
											).pipe(
												Effect.annotateLogs({
													"maple.clickhouse.restart_sql": restart,
													"maple.clickhouse.restart_error":
														causeMessage(restartCause),
												}),
											),
										),
									),
								).pipe(Effect.andThen(Effect.failCause(cause)))
							: Effect.fail(
									new SchemaApplyMergesLeftStoppedError({
										message: `${causeMessage(cause)}\n${restore?.recovery ?? ""}`,
									}),
								),
				),
		),
	)
}

interface SkippedFeature {
	readonly id: string
	readonly reason: string
}

/**
 * Typed failures (a bad payload, a missing encryption key, a step whose retries
 * are spent) propagate rather than die: alchemy's bridge rejects the run with any of them.
 */
export const runClickHouseSchemaApply = (
	payload: SchemaApplyWorkflowPayload,
): Effect.Effect<
	SchemaApplyWorkflowResult,
	| SchemaApplyPayloadError
	| SchemaApplyConfigError
	| ClickHouseExecError
	| DatabaseError
	| SchemaApplyMergesLeftStoppedError,
	Database | Cloudflare.WorkflowStep | HttpClient.HttpClient
> =>
	Effect.gen(function* () {
		const orgId = yield* Schema.decodeEffect(OrgId)(payload.orgId).pipe(
			Effect.mapError(
				(error) => new SchemaApplyPayloadError({ message: error.message, rawOrgId: payload.orgId }),
			),
		)
		if (typeof payload.runId !== "string" || payload.runId.length === 0) {
			return yield* new SchemaApplyPayloadError({
				message: "Schema apply payload has no run id",
				rawOrgId: payload.orgId,
			})
		}
		const fence: RunFence = { database: yield* Database, orgId, runId: payload.runId }
		const { database } = fence

		// Inside the protected region below: a config-load failure (settings row
		// deleted, missing encryption key, decrypt failure, invalid URL) must still
		// transition the run row to failed, or the service reads the leftover
		// "queued" as already_running and the org can never apply its schema again.
		const markFailed = (cause: Cause.Cause<unknown>) =>
			Effect.gen(function* () {
				const finishedAt = yield* Clock.currentTimeMillis
				const message = causeMessage(cause)
				// Only the run that still owns the row may report the org's sync error.
				const owned = yield* updateRun(fence, {
					status: "failed",
					errorMessage: message,
					finishedAt,
				}).pipe(
					Effect.as(true),
					Effect.catchTag("@maple/api/workflows/SchemaApplyRunSupersededError", () =>
						Effect.succeed(false),
					),
					Effect.catch((error) =>
						Effect.logWarning("Failed to mark schema apply run failed", error.message).pipe(
							Effect.as(true),
						),
					),
				)
				if (!owned) return
				yield* database
					.execute((db) =>
						db.run(
							PG.update(OrgClickHouseSettings)
								.set({
									syncStatus: "error",
									lastSyncError: message,
									updatedAt: finishedAt,
								})
								.where(($) => [$.orgId.eq(orgId)]),
						),
					)
					.pipe(
						Effect.ignore({
							log: true,
							message: "Failed to record schema apply error on settings",
						}),
					)
				yield* bustRuntimeConfigCache(orgId)
			})

		return yield* applySchema(fence).pipe(
			// A reclaimed run ends quietly: the newer run owns the row and the org's sync status.
			Effect.catchTag("@maple/api/workflows/SchemaApplyRunSupersededError", () =>
				Effect.succeed<SchemaApplyWorkflowResult>({ status: "superseded", appliedVersions: [] }),
			),
			Effect.catchCauseIf(
				(cause) => !Cause.hasInterruptsOnly(cause),
				(cause) => markFailed(cause).pipe(Effect.andThen(Effect.failCause(cause))),
			),
		)
	})

const applySchema = (fence: RunFence) =>
	Effect.gen(function* () {
		const { database, orgId } = fence
		const encryptionKeyText = yield* Config.Redacted(PRIMARY_KEY_ENV).pipe(
			Effect.mapError(
				(error) =>
					new SchemaApplyConfigError({
						message: `${PRIMARY_KEY_ENV} is not configured: ${error.message}`,
					}),
			),
		)
		const decryptionKeysText = yield* Config.option(Config.Redacted(DECRYPTION_KEYS_ENV)).pipe(
			Effect.mapError(
				(error) =>
					new SchemaApplyConfigError({
						message: `${DECRYPTION_KEYS_ENV} is not readable: ${error.message}`,
					}),
			),
		)
		// A malformed key fails here: later it would surface as a misleading decryption error.
		const keyring = yield* parseSecretKeyring(
			{
				primary: Redacted.value(encryptionKeyText),
				decryptOnly: Option.map(decryptionKeysText, Redacted.value),
			},
			(message) => new SchemaApplyConfigError({ message }),
		)
		const appliedVersions: number[] = []
		const skippedFeatures: SkippedFeature[] = []

		const cfg = yield* durableStep(
			"load-config",
			Effect.gen(function* () {
				const c = yield* loadConfig(database, orgId, keyring)
				const startedAt = yield* Clock.currentTimeMillis
				yield* updateRun(fence, {
					status: "running",
					phase: "connecting",
					errorMessage: null,
					startedAt,
				})
				return c
			}),
			STEP,
		)

		yield* durableStep("ensure-bookkeeping", ensureMigrationsTable(cfg), STEP)
		const applied = yield* durableStep("read-applied", readAppliedVersions(cfg), STEP)
		const appliedSet = new Set(applied)

		yield* Effect.forEach(
			Arr.filter(
				clickHouseMigrations,
				(migration) => migration.requiredForIngest !== false && !appliedSet.has(migration.version),
			),
			(migration) =>
				Effect.gen(function* () {
					const steps = yield* durableStep(
						`plan-m${migration.version}`,
						planMigrationSteps(cfg, migration),
						STEP,
					)
					yield* Effect.forEach(
						steps,
						(s, index) =>
							// Progress rides inside the step: the body replays, so a write there
							// would repeat, and a clock read there would differ per replay.
							runPlannedStep(
								s,
								durableStep(
									`m${migration.version}:${s.name}`,
									execPlannedStep(s, (sql) =>
										fencedExec(
											fence,
											cfg,
											{
												phase: `migration ${migration.version} · ${s.name}`,
												currentMigration: migration.version,
												stepsTotal: steps.length,
												stepsDone: index,
											},
											sql,
										),
									),
									STEP,
								),
								(label, sql) =>
									durableStep(
										`m${migration.version}:${s.name}:${label}`,
										fencedExec(fence, cfg, { phase: "restarting merges" }, sql),
										STEP,
									),
							),
						{ discard: true },
					)
					yield* durableStep(
						`record-m${migration.version}`,
						recordVersion(cfg, migration.version, migration.description),
						STEP,
					)
					appliedVersions.push(migration.version)
				}),
			{ discard: true },
		)

		// Snapshot-diff additive pass: create snapshot objects missing on the
		// cluster + add missing columns (metadata-only, fits a step easily).
		yield* durableStep(
			"snapshot-diff",
			updateRun(fence, { phase: "reconciling schema snapshot" }).pipe(
				Effect.andThen(withRunHeartbeat(fence, reconcileSchemaSnapshot(cfg))),
			),
			STEP,
		)

		// Correctness is complete before optional performance work begins. This
		// keeps direct ingest ready even when a version-gated index cannot be
		// installed due to permissions, server support, or transient load.
		yield* durableStep(
			"stamp-correctness",
			Effect.gen(function* () {
				// Only the run that still owns the row speaks for the org's settings.
				yield* updateRun(fence, { phase: "stamping schema version" })
				const stampedAt = yield* Clock.currentTimeMillis
				yield* database.execute((db) =>
					db.run(
						PG.update(OrgClickHouseSettings)
							.set({
								lastSyncAt: stampedAt,
								lastSyncError: null,
								syncStatus: "connected",
								schemaVersion: clickHouseSchemaVersion,
								updatedAt: stampedAt,
							})
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				yield* bustRuntimeConfigCache(orgId)
			}),
			STEP,
		)

		yield* Effect.forEach(
			clickHouseMigrations,
			(migration) =>
				Effect.gen(function* () {
					if (migration.requiredForIngest !== false || appliedSet.has(migration.version)) return
					const applyPerformanceMigration = Effect.gen(function* () {
						const steps = yield* durableStep(
							`plan-performance-m${migration.version}`,
							planMigrationSteps(cfg, migration),
							STEP,
						)
						yield* Effect.forEach(
							steps,
							(migrationStep, index) =>
								runPlannedStep(
									migrationStep,
									durableStep(
										`performance-m${migration.version}:${migrationStep.name}`,
										execPlannedStep(migrationStep, (sql) =>
											fencedExec(
												fence,
												cfg,
												{
													phase: `performance migration ${migration.version} · ${index + 1}/${steps.length}`,
													currentMigration: migration.version,
													stepsTotal: steps.length,
													stepsDone: index,
												},
												sql,
											),
										),
										STEP,
									),
									(label, sql) =>
										durableStep(
											`performance-m${migration.version}:${migrationStep.name}:${label}`,
											fencedExec(fence, cfg, { phase: "restarting merges" }, sql),
											STEP,
										),
								),
							{ discard: true },
						)
						yield* durableStep(
							`record-performance-m${migration.version}`,
							recordVersion(cfg, migration.version, migration.description),
							STEP,
						)
						appliedSet.add(migration.version)
						appliedVersions.push(migration.version)
					})
					// A performance migration that cannot be installed is skipped, unless it drops a
					// view it recreates (`failureIsFatal`): that fails the run, ingest stays ready.
					return yield* applyPerformanceMigration.pipe(
						Effect.catchCauseIf(
							(cause) => migrationFailureIsSkippable(migration) && isSkippable(cause),
							(cause) =>
								Effect.sync(() => {
									skippedFeatures.push({
										id: `migration_${migration.version}`,
										reason: causeMessage(cause),
									})
								}),
						),
					)
				}),
			{ discard: true },
		)

		const optionalFeatureState = yield* loadOptionalFeatureState({
			ensureBookkeeping: durableStep("ensure-feature-bookkeeping", ensureFeaturesTable(cfg), STEP),
			readServerVersion: durableStep(
				"read-clickhouse-version",
				execClickHouse(cfg, "SELECT version() FORMAT TabSeparated").pipe(
					Effect.map((value) => Str.trim(value)),
				),
				STEP,
			),
			readAppliedFeatureRevisions: durableStep(
				"read-applied-features",
				readAppliedFeatureRevisions(cfg),
				STEP,
			).pipe(Effect.map((entries) => new Map(entries))),
		})
		if (!optionalFeatureState.available) {
			skippedFeatures.push({ id: "feature_reconciliation", reason: optionalFeatureState.reason })
		}
		if (optionalFeatureState.available) {
			const { serverVersion, appliedFeatureRevisions } = optionalFeatureState
			yield* Effect.forEach(
				clickHouseSchemaFeatures,
				(feature) =>
					Effect.gen(function* () {
						if (!featureSupportedByVersion(feature, serverVersion)) {
							skippedFeatures.push({
								id: feature.id,
								reason: `requires ClickHouse ${feature.minClickHouseVersion}+`,
							})
							return
						}
						if ((appliedFeatureRevisions.get(feature.id) ?? 0) >= feature.revision) return

						const applyFeature = Effect.gen(function* () {
							const sortingKeyRequirement = feature.satisfiedBySortingKey
							const satisfied = sortingKeyRequirement
								? yield* durableStep(
										`feature-${feature.id}:inspect`,
										Effect.gen(function* () {
											const table = quoteClickHouseString(sortingKeyRequirement.table)
											const result = yield* execClickHouse(
												cfg,
												`SELECT sorting_key FROM system.tables WHERE database = currentDatabase() AND name = ${table} FORMAT JSONEachRow`,
											)
											const row = parseSortingKeyRows(result)[0]
											return (
												normalizeExpression(row?.sorting_key ?? "") ===
												normalizeExpression(sortingKeyRequirement.expected)
											)
										}),
										STEP,
									)
								: false

							if (!satisfied) {
								yield* Effect.forEach(
									feature.statements,
									(statement, index) =>
										durableStep(
											`feature-${feature.id}:${index + 1}`,
											fencedExec(
												fence,
												cfg,
												{
													phase: `feature ${feature.id} · ${index + 1}/${feature.statements.length}`,
												},
												statement,
											),
											STEP,
										),
									{ discard: true },
								)
							}
							yield* durableStep(
								`feature-${feature.id}:record`,
								recordFeature(cfg, feature.id, feature.revision, feature.description),
								STEP,
							)
						})
						return yield* applyFeature.pipe(
							Effect.catchCauseIf(isSkippable, (cause) =>
								Effect.sync(() => {
									skippedFeatures.push({ id: feature.id, reason: causeMessage(cause) })
								}),
							),
						)
					}),
				{ discard: true },
			)
		}

		yield* durableStep(
			"finalize",
			Effect.gen(function* () {
				const finishedAt = yield* Clock.currentTimeMillis
				yield* updateRun(fence, {
					status: "succeeded",
					phase: "done",
					currentMigration: null,
					appliedVersions,
					skipped: skippedFeatures,
					finishedAt,
				})
			}),
			STEP,
		)

		const result: SchemaApplyWorkflowResult = { status: "succeeded", appliedVersions }
		return result
	})
