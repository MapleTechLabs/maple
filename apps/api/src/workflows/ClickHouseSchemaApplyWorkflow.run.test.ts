import { ClickHouseSettingsStore } from "@maple/backend-core/org/ClickHouseSettingsStore"
import { afterEach, assert, describe, it } from "@effect/vitest"
import * as Cloudflare from "@alchemy.run/cloudflare"
import { Cause, Effect, Exit, Fiber, Layer, Option, Schema, Array as Arr, String as Str } from "effect"
import { TestClock } from "effect/testing"
import { OrgId } from "@maple/domain/http"
import { FetchHttpClient } from "effect/http"

import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	queryFirstRow,
	type TestDb,
} from "@maple/backend-testing/test-pglite"

import { EdgeCacheServiceLive } from "@maple/backend-platform/CacheBackendLive"
import { parseSecretKeyring, sealSecret } from "@maple/backend-platform/SecretBox"
import { clickHousePasswordSlot } from "@maple/backend-platform/secret-slots"
import { workerEnvLayer } from "@maple/infra/worker-runtime"
import {
	expandMigrationToSteps,
	migrations,
	parseEmittedStatement,
	type ActualTable,
	type ApplyStep,
	type DesiredTable,
} from "@maple/domain/clickhouse"
import { latestSnapshotStatements } from "@maple/domain/generated/clickhouse-schema"
import {
	ClickHouseExecError,
	execClickHouse,
	loadOptionalFeatureState,
	runClickHouseSchemaApply,
	runPlannedStep,
	SchemaApplyRunSupersededError,
	snapshotDiffStatements,
	withRunHeartbeat,
} from "./ClickHouseSchemaApplyWorkflow.run"

/** The step's Effect as `task` hands it over, with the body context already provided. */
const stepEffect = <T, E, R, RR>(options: Cloudflare.WorkflowTaskOptions<T, R, RR, E>): Effect.Effect<T, E> =>
	// SAFETY: alchemy's own step wrapper makes the same narrowing before it runs the Effect.
	options.effect as Effect.Effect<T, E>

/** Runs each durable step's Effect directly — no retries, no persistence. */
const inlineStep: Cloudflare.WorkflowStep["Service"] = {
	do: (options) => stepEffect(options),
	sleep: () => Effect.void,
	sleepUntil: () => Effect.void,
	waitForEvent: () => Effect.never,
}

class ClickHouseDenied extends Schema.TaggedError<ClickHouseDenied>()("ClickHouseDenied", {
	message: Schema.String,
}) {}

describe("loadOptionalFeatureState", () => {
	const successfulReads = {
		readServerVersion: Effect.succeed("26.2.1"),
		readAppliedFeatureRevisions: Effect.succeed(new Map([["search_text_v1", 1]])),
	}

	it.effect("re-propagates interrupts instead of collapsing them to unavailable", () =>
		Effect.gen(function* () {
			const exit = yield* Effect.exit(
				loadOptionalFeatureState({
					...successfulReads,
					ensureBookkeeping: Effect.interrupt,
				}),
			)
			assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))
		}),
	)
})

describe("runClickHouseSchemaApply failure bookkeeping", () => {
	const trackedDbs: TestDb[] = []
	afterEach(() => cleanupTestDbs(trackedDbs))

	const ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64")

	/** The run as the alchemy class provides it (env as `ConfigProvider`), minus the connection scope and telemetry. */
	const runFor = (testDb: TestDb, env: Record<string, unknown>, orgId: string, runId = "run-1") =>
		runClickHouseSchemaApply({ orgId, runId }).pipe(
			Effect.provide([
				testDb.layer,
				Layer.succeed(Cloudflare.WorkflowStep, inlineStep),
				workerEnvLayer(env),
				FetchHttpClient.layer,
				EdgeCacheServiceLive,
			]),
			Effect.scoped,
			Effect.exit,
		)

	const seedQueuedRun = (testDb: TestDb, orgId: string, runId = "run-1", status = "queued") =>
		Effect.promise(() =>
			executeSql(
				testDb,
				`INSERT INTO org_clickhouse_schema_apply_runs (org_id, workflow_instance_id, status, phase, created_at, updated_at)
				 VALUES ($1, $2, $3, 'queued', now(), now())`,
				[orgId, runId, status],
			),
		)

	/** A settings row the run accepts: no password, plain HTTP to an external host. */
	const seedSettings = (
		testDb: TestDb,
		orgId: string,
		chUrl = "http://clickhouse.example.test:8123",
		chDatabase = "default",
	) =>
		Effect.promise(() =>
			executeSql(
				testDb,
				`INSERT INTO org_clickhouse_settings (org_id, ch_url, ch_user, ch_database, sync_status, created_at, updated_at, created_by, updated_by)
				 VALUES ($1, $2, 'default', $3, 'connected', now(), now(), 'u', 'u')`,
				[orgId, chUrl, chDatabase],
			),
		)

	/** A passworded row. On plain HTTP the run refuses it, but only after opening the password. */
	const seedPasswordSettings = (
		testDb: TestDb,
		orgId: string,
		key: string,
		chUrl = "http://clickhouse.example.test:8123",
	) =>
		Effect.gen(function* () {
			const keyring = yield* parseSecretKeyring(
				{ primary: key, decryptOnly: Option.none() },
				(message) => message,
			)
			const sealed = yield* sealSecret(
				keyring,
				clickHousePasswordSlot,
				{ orgId, chUrl },
				"stored-password",
				(message) => message,
			)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO org_clickhouse_settings (org_id, ch_url, ch_user, ch_database, ch_password_ciphertext, ch_password_iv, ch_password_tag, sync_status, created_at, updated_at, created_by, updated_by)
					 VALUES ($1, $2, 'default', 'default', $3, $4, $5, 'connected', now(), now(), 'u', 'u')`,
					[orgId, chUrl, sealed.ciphertext, sealed.iv, sealed.tag],
				),
			)
		}).pipe(Effect.orDie)

	const readRun = (testDb: TestDb, orgId: string) =>
		Effect.promise(() =>
			queryFirstRow<{
				status: string
				error_message: string | null
				workflow_instance_id: string | null
				phase: string | null
			}>(
				testDb,
				"SELECT status, error_message, workflow_instance_id, phase FROM org_clickhouse_schema_apply_runs WHERE org_id = $1",
				[orgId],
			),
		)

	const readSyncStatus = (testDb: TestDb, orgId: string) =>
		Effect.promise(() =>
			queryFirstRow<{ sync_status: string; last_sync_error: string | null }>(
				testDb,
				"SELECT sync_status, last_sync_error FROM org_clickhouse_settings WHERE org_id = $1",
				[orgId],
			),
		)

	it.effect("a reclaimed instance stops before touching the cluster and leaves the new run alone", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			// A newer applySchema reclaimed the row for run-new; run-old wakes up afterwards.
			yield* seedQueuedRun(testDb, "org_wf_stale", "run-new", "running")
			yield* seedSettings(testDb, "org_wf_stale")

			const exit = yield* runFor(
				testDb,
				{ MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY },
				"org_wf_stale",
				"run-old",
			)
			assert.deepStrictEqual(exit, Exit.succeed({ status: "superseded", appliedVersions: [] }))

			const row = yield* readRun(testDb, "org_wf_stale")
			assert.strictEqual(row?.workflow_instance_id, "run-new")
			assert.strictEqual(row?.status, "running")
			assert.strictEqual(row?.phase, "queued")
			assert.strictEqual((yield* readSyncStatus(testDb, "org_wf_stale"))?.sync_status, "connected")
		}),
	)

	it.effect("a reclaimed instance that fails cannot mark the new run failed", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* seedQueuedRun(testDb, "org_wf_stale_fail", "run-new")
			yield* seedSettings(testDb, "org_wf_stale_fail")

			// No encryption key: run-old fails before its first step and takes the failure path.
			const exit = yield* runFor(testDb, {}, "org_wf_stale_fail", "run-old")
			assert.include(failureMessage(exit), "MAPLE_INGEST_KEY_ENCRYPTION_KEY")

			const row = yield* readRun(testDb, "org_wf_stale_fail")
			assert.strictEqual(row?.status, "queued")
			assert.strictEqual(row?.error_message, null)
			assert.strictEqual((yield* readSyncStatus(testDb, "org_wf_stale_fail"))?.sync_status, "connected")
		}),
	)

	it.effect("records the org's sync error even if the run status update rolls back", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"ALTER TABLE org_clickhouse_schema_apply_runs ADD CONSTRAINT reject_failure CHECK (status <> 'failed')",
				),
			)
			for (const status of ["queued", "running"]) {
				const orgId = `org_wf_rollback_${status}`
				yield* seedQueuedRun(testDb, orgId, "run-1", status)
				yield* seedSettings(testDb, orgId)
				const exit = yield* runFor(testDb, {}, orgId)
				assert.include(failureMessage(exit), "MAPLE_INGEST_KEY_ENCRYPTION_KEY")
				assert.strictEqual((yield* readRun(testDb, orgId))?.status, status)
				const settings = yield* readSyncStatus(testDb, orgId)
				assert.strictEqual(settings?.sync_status, "error")
				assert.include(settings?.last_sync_error ?? "", "MAPLE_INGEST_KEY_ENCRYPTION_KEY")
			}
		}),
	)

	/** A step that spent its retries and a typed failure outside the steps both stay in the error channel. */
	const failureMessage = (exit: Exit.Exit<unknown, unknown>): string => {
		assert.isTrue(Exit.isFailure(exit))
		if (!Exit.isFailure(exit)) return ""
		assert.isTrue(Arr.some(exit.cause.reasons, Cause.isFailReason))
		const error = Cause.squash(exit.cause)
		return error instanceof Error ? error.message : String(error)
	}

	it.effect("opens a password sealed before a key rotation only with the retired key configured", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			const retiredKey = Buffer.alloc(32, 6).toString("base64")
			yield* seedQueuedRun(testDb, "org_wf_rotated")
			yield* seedPasswordSettings(testDb, "org_wf_rotated", retiredKey)
			yield* seedQueuedRun(testDb, "org_wf_key_gone")
			yield* seedPasswordSettings(testDb, "org_wf_key_gone", retiredKey)

			const opened = yield* runFor(
				testDb,
				{
					MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY,
					MAPLE_INGEST_KEY_DECRYPTION_KEYS: retiredKey,
				},
				"org_wf_rotated",
			)
			assert.include(failureMessage(opened), "must use HTTPS when a password is configured")

			const unreadable = yield* runFor(
				testDb,
				{ MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY },
				"org_wf_key_gone",
			)
			assert.include(failureMessage(unreadable), "password could not be decrypted")
		}),
	)

	it.effect("keeps the ClickHouse password out of every step result Cloudflare stores", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* seedQueuedRun(testDb, "org_wf_secret")
			yield* seedPasswordSettings(
				testDb,
				"org_wf_secret",
				ENCRYPTION_KEY,
				"https://clickhouse.example.test",
			)
			const stored: Array<unknown> = []
			const recordingStep: Cloudflare.WorkflowStep["Service"] = {
				...inlineStep,
				do: (options) =>
					Effect.tap(stepEffect(options), (value) => Effect.sync(() => void stored.push(value))),
			}
			const passwords: Array<string | null> = []
			const fetchImpl: typeof fetch = async (_input, init) => {
				passwords.push(new Headers(init?.headers).get("x-clickhouse-key"))
				return new Response("stop here", { status: 400 })
			}
			yield* runClickHouseSchemaApply({ orgId: "org_wf_secret", runId: "run-1" }).pipe(
				Effect.provide([
					testDb.layer,
					Layer.succeed(Cloudflare.WorkflowStep, recordingStep),
					workerEnvLayer({ MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY }),
					FetchHttpClient.layer,
					EdgeCacheServiceLive,
				]),
				Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
				Effect.scoped,
				Effect.exit,
			)
			// The cluster was reached with the password, so the run did open it.
			assert.deepStrictEqual(Arr.dedupe(passwords), ["stored-password"])
			assert.isAbove(stored.length, 0)
			assert.notInclude(JSON.stringify(stored), "stored-password")
		}),
	)

	it.effect("refuses loopback and metadata ClickHouse URLs before connecting", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			let requests = 0
			const fetchImpl: typeof fetch = async () => {
				requests += 1
				return new Response(null, { status: 400 })
			}
			for (const [orgId, url] of [
				["org_wf_metadata", "http://169.254.169.254/latest/meta-data/"],
				["org_wf_loopback", "http://127.0.0.1:8123"],
			] as const) {
				yield* seedQueuedRun(testDb, orgId)
				yield* seedSettings(testDb, orgId, url)
				const exit = yield* runFor(
					testDb,
					{ MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY },
					orgId,
				).pipe(Effect.provideService(FetchHttpClient.Fetch, fetchImpl))
				assert.strictEqual(requests, 0)
				assert.include(failureMessage(exit), "not allowed")
				assert.strictEqual((yield* readRun(testDb, orgId))?.status, "failed")
			}
		}),
	)

	it.effect("escapes backslashes and quotes in database names when introspecting system tables", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* seedQueuedRun(testDb, "org_wf_escape")
			yield* seedSettings(
				testDb,
				"org_wf_escape",
				"http://clickhouse.example.test:8123",
				"x\\' OR 1=1 --",
			)

			const allVersionsBody = Arr.join(
				Arr.map(migrations, (m) => `{"version":${m.version}}`),
				"\n",
			)
			const capturedSql: string[] = []
			const decoder = new TextDecoder()
			const fetchImpl: typeof fetch = async (_input, init) => {
				const body = init?.body
				const sql =
					typeof body === "string" ? body : body instanceof Uint8Array ? decoder.decode(body) : ""
				capturedSql.push(sql)
				if (Str.startsWith("SELECT version FROM")(sql)) {
					return new Response(`${allVersionsBody}\n`, { status: 200 })
				}
				if (Str.includes("FROM system.columns")(sql)) {
					return new Response("stop after columns probe", { status: 400 })
				}
				return new Response("", { status: 200 })
			}

			yield* runClickHouseSchemaApply({ orgId: "org_wf_escape", runId: "run-1" }).pipe(
				Effect.provide([
					testDb.layer,
					Layer.succeed(Cloudflare.WorkflowStep, inlineStep),
					workerEnvLayer({ MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY }),
					FetchHttpClient.layer,
					EdgeCacheServiceLive,
				]),
				Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
				Effect.scoped,
				Effect.exit,
			)

			assert.include(
				capturedSql,
				"SELECT name, engine FROM system.tables WHERE database = 'x\\\\\\' OR 1=1 --' FORMAT JSONEachRow",
			)
			assert.include(
				capturedSql,
				"SELECT table, name, type FROM system.columns WHERE database = 'x\\\\\\' OR 1=1 --' FORMAT JSONEachRow",
			)
		}),
	)

	it.effect("creates a view that replaces another only as it drops the old one", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* seedQueuedRun(testDb, "org_wf_retired")
			yield* seedSettings(testDb, "org_wf_retired", "http://clickhouse.example.test:8123", "maple")
			// 0092 is still pending, so only the snapshot diff can create the new views.
			const applied = Arr.join(
				Arr.map(
					Arr.filter(migrations, (m) => m.version < 92),
					(m) => `{"version":${m.version}}`,
				),
				"\n",
			)
			const ran: string[] = []
			const decoder = new TextDecoder()
			const fetchImpl: typeof fetch = async (_input, init) => {
				const body = init?.body
				const sql =
					typeof body === "string" ? body : body instanceof Uint8Array ? decoder.decode(body) : ""
				ran.push(sql)
				return new Response(Str.startsWith("SELECT version FROM")(sql) ? `${applied}\n` : "", {
					status: 200,
				})
			}
			yield* runClickHouseSchemaApply({ orgId: "org_wf_retired", runId: "run-1" }).pipe(
				Effect.provide([
					testDb.layer,
					Layer.succeed(Cloudflare.WorkflowStep, inlineStep),
					workerEnvLayer({ MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY }),
					FetchHttpClient.layer,
					EdgeCacheServiceLive,
				]),
				Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
				Effect.scoped,
			)
			const positions = (kind: string, view: string) =>
				Arr.flatMap(ran, (sql, index) =>
					Str.startsWith(kind)(sql) && new RegExp(`^[^(]*\\b${view}\\b`).test(sql) ? [index] : [],
				)
			const created = positions("CREATE MATERIALIZED VIEW", "error_events_by_time_cascade_mv")
			const dropped = positions("DROP VIEW", "error_events_by_time_mv")
			// The snapshot diff leaves the replacement to 0092, which creates it and drops the old one.
			assert.deepStrictEqual([created.length, dropped.length], [1, 1])
			assert.strictEqual(dropped[0], (created[0] ?? -1) + 1)
		}),
	)

	it.effect("leaves the run status untouched when interrupted (DO reset replay)", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(trackedDbs)
			yield* seedQueuedRun(testDb, "org_wf_interrupt")
			yield* seedSettings(testDb, "org_wf_interrupt")

			const interruptingStep: Cloudflare.WorkflowStep["Service"] = {
				...inlineStep,
				do: () => Effect.interrupt,
			}
			const exit = yield* runClickHouseSchemaApply({ orgId: "org_wf_interrupt", runId: "run-1" }).pipe(
				Effect.provide([
					testDb.layer,
					Layer.succeed(Cloudflare.WorkflowStep, interruptingStep),
					workerEnvLayer({ MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY }),
					FetchHttpClient.layer,
					EdgeCacheServiceLive,
				]),
				Effect.scoped,
				Effect.exit,
			)
			assert.isTrue(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause))

			const row = yield* readRun(testDb, "org_wf_interrupt")
			assert.strictEqual(row?.status, "queued")
			assert.strictEqual(row?.error_message, null)
			assert.strictEqual((yield* readSyncStatus(testDb, "org_wf_interrupt"))?.sync_status, "connected")
		}),
	)
})

describe("withRunHeartbeat", () => {
	const trackedDbs: TestDb[] = []
	afterEach(() => cleanupTestDbs(trackedDbs))
	const ORG = Schema.decodeSync(OrgId)("org_wf_heartbeat")

	const updatedAt = (testDb: TestDb) =>
		Effect.promise(() =>
			queryFirstRow<{ updated_at: Date }>(
				testDb,
				"SELECT updated_at FROM org_clickhouse_schema_apply_runs WHERE org_id = $1",
				[ORG],
			),
		).pipe(Effect.map((row) => row?.updated_at.getTime()))

	it.effect("keeps a long statement's run fresh, and abandons it once the run is reclaimed", () => {
		const testDb = createTestDb(trackedDbs)
		return Effect.gen(function* () {
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO org_clickhouse_schema_apply_runs (org_id, workflow_instance_id, status, created_at, updated_at)
					 VALUES ($1, 'run-1', 'running', to_timestamp(0), to_timestamp(0))`,
					[ORG],
				),
			)
			const store = yield* ClickHouseSettingsStore.make
			const fence = store.forRun(ORG, "run-1")
			// A backfill chunk that outlasts the staleness window.
			const fiber = yield* withRunHeartbeat(fence, Effect.never).pipe(Effect.forkChild)

			yield* TestClock.adjust("5 minutes")
			assert.strictEqual(yield* updatedAt(testDb), 5 * 60_000)

			yield* Effect.promise(() =>
				executeSql(
					testDb,
					"UPDATE org_clickhouse_schema_apply_runs SET workflow_instance_id = 'run-2' WHERE org_id = $1",
					[ORG],
				),
			)
			yield* TestClock.adjust("5 minutes")
			const exit = yield* Fiber.await(fiber)
			assert.isTrue(Exit.isFailure(exit))
			if (Exit.isFailure(exit)) {
				assert.include(String(Cause.squash(exit.cause)), "SchemaApplyRunSuperseded")
			}
			assert.strictEqual(yield* updatedAt(testDb), 5 * 60_000)
		}).pipe(Effect.provide(testDb.layer))
	})
})

describe("snapshotDiffStatements", () => {
	/** The snapshot's own table, and the same table on a v75 cluster: every column but `dropped`. */
	const tableAt = (name: string, dropped: ReadonlyArray<string>) => {
		const statement = Arr.findFirst(latestSnapshotStatements, (stmt) =>
			Str.startsWith(`CREATE TABLE IF NOT EXISTS ${name} (`)(stmt),
		).pipe(Option.getOrThrow)
		const parsed = parseEmittedStatement(statement)
		assert.isTrue(parsed?.kind === "table")
		const columns = parsed?.kind === "table" ? parsed.columns : []
		const desired: DesiredTable = { name, kind: "table", columns, createStatement: statement }
		const actual: ActualTable = {
			name,
			kind: "table",
			columns: Arr.filter(columns, (column) => !dropped.includes(column.name)),
		}
		return { desired, actual }
	}

	it("leaves the columns 0077 adds to a sorting key to 0077, and still adds other missing columns", () => {
		const tables = [
			tableAt("trace_index", ["RetentionDays"]),
			tableAt("trace_facets_hourly", ["RetentionDays"]),
			tableAt("service_map_spans", ["RetentionDays"]),
		]
		const statements = snapshotDiffStatements(
			Arr.map(tables, (table) => table.desired),
			new Map(Arr.map(tables, (table) => [table.actual.name, table.actual])),
			"maple",
			new Set(),
		)
		assert.deepStrictEqual(statements, [
			"ALTER TABLE `maple`.`service_map_spans` ADD COLUMN IF NOT EXISTS RetentionDays UInt16 DEFAULT 30",
		])
	})
})

describe("runPlannedStep", () => {
	const retentionStorageSteps = expandMigrationToSteps(
		Option.getOrThrow(Arr.findFirst(migrations, (candidate) => candidate.version === 77)),
		"maple",
		() => Effect.succeed(""),
	)
	/** A cluster that rejects `failing`, and answers the DEFAULT read-back with `defaultNow`. */
	const cluster = (failing: string, defaultNow: string) => {
		const executed: string[] = []
		const exec = (sql: string) =>
			Effect.suspend(() => {
				executed.push(sql)
				if (Str.startsWith(failing)(sql))
					return Effect.fail(new ClickHouseDenied({ message: "BAD_ARGUMENTS" }))
				return Effect.succeed(
					Str.startsWith("SELECT default_expression")(sql)
						? `{"default_expression":"${defaultNow}"}\n`
						: "",
				)
			})
		return { executed, exec }
	}
	const applyAll = (
		steps: ReadonlyArray<ApplyStep>,
		exec: (sql: string) => Effect.Effect<string, ClickHouseDenied>,
	) =>
		Effect.exit(
			Effect.forEach(
				steps,
				(step) => runPlannedStep(step, exec(step.sql), (_label, sql) => exec(sql)),
				{
					discard: true,
				},
			),
		)

	it.effect("leaves merges stopped when the DEFAULT cannot be restored, and says what to run", () =>
		Effect.gen(function* () {
			const steps = yield* retentionStorageSteps
			const { executed, exec } = cluster("ALTER TABLE trace_index MODIFY COLUMN", "")
			const exit = yield* applyAll(steps, exec)
			const failure = Exit.findErrorOption(exit)
			assert.deepStrictEqual(
				Option.map(failure, (error) => error._tag),
				Option.some("@maple/api/workflows/SchemaApplyMergesLeftStoppedError"),
			)
			const message = Option.getOrThrow(Option.map(failure, (error) => error.message))
			assert.isTrue(Str.startsWith("BAD_ARGUMENTS\n")(message))
			assert.include(message, "`ALTER TABLE trace_index MODIFY COLUMN RetentionDays UInt16 DEFAULT 30`")
			assert.include(message, "`SYSTEM START MERGES trace_index`")
			assert.notInclude(executed, "SYSTEM START MERGES trace_index")

			// keeps the step's failure when the restart fails, and restarts nothing for a lost run
			const restarts: string[] = []
			const step = { onFailure: "SYSTEM START MERGES t" }
			const restart = (_label: string, sql: string) =>
				Effect.sync(() => restarts.push(sql)).pipe(
					Effect.andThen(Effect.fail(new ClickHouseDenied({ message: "START denied" }))),
				)
			const failed = yield* Effect.exit(
				runPlannedStep(step, Effect.fail(new ClickHouseDenied({ message: "ALTER denied" })), restart),
			)
			assert.deepStrictEqual(
				Option.map(Exit.findErrorOption(failed), (error) => error.message),
				Option.some("ALTER denied"),
			)
			const interrupted = yield* Effect.exit(runPlannedStep(step, Effect.interrupt, restart))
			assert.isTrue(Exit.hasInterrupts(interrupted))
			assert.deepStrictEqual(restarts, ["SYSTEM START MERGES t"])

			// A newer run owns the cluster and may have merges stopped for its own key change.
			const superseded = yield* Effect.exit(
				runPlannedStep(
					step,
					Effect.fail(
						new SchemaApplyRunSupersededError({
							message: "run reclaimed",
							orgId: Schema.decodeSync(OrgId)("org_superseded"),
							runId: "run-old",
						}),
					),
					restart,
				),
			)
			assert.deepStrictEqual(
				Option.map(Exit.findErrorOption(superseded), (error) => error._tag),
				Option.some("@maple/api/workflows/SchemaApplyRunSupersededError"),
			)
			assert.deepStrictEqual(restarts, ["SYSTEM START MERGES t"])
		}),
	)
})

describe("execClickHouse response bounds", () => {
	const cfg = {
		url: "https://clickhouse.example.test",
		user: "default",
		password: "secret",
		database: "maple",
	}

	it.effect("rejects a 307 redirect without reading the response body", () =>
		Effect.gen(function* () {
			let bodyPulled = false
			const redirectResponse = new Response(
				new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							bodyPulled = true
							controller.enqueue(new TextEncoder().encode("redirect body"))
							controller.close()
						},
					},
					{ highWaterMark: 0 },
				),
				{ status: 307, headers: { Location: "https://evil.example/steal" } },
			)
			const fetchImpl: typeof fetch = async (_input, init) => {
				assert.strictEqual(init?.redirect, "manual")
				return redirectResponse
			}

			const error = yield* Effect.flip(
				execClickHouse(cfg, "SELECT 1").pipe(
					Effect.provide(FetchHttpClient.layer),
					Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
				),
			)
			assert.instanceOf(error, ClickHouseExecError)
			assert.strictEqual(error.status, 307)
			assert.include(error.message, "redirect")
			assert.isFalse(bodyPulled)
			assert.isFalse(redirectResponse.bodyUsed)
		}),
	)

	it.effect("rejects an oversized 2xx response body without buffering past the limit", () =>
		Effect.gen(function* () {
			let pulls = 0
			const chunk = new Uint8Array(64 * 1024).fill(65)
			const fetchImpl: typeof fetch = async () =>
				new Response(
					new ReadableStream<Uint8Array>({
						pull(controller) {
							pulls++
							controller.enqueue(chunk)
						},
					}),
					{ status: 200 },
				)

			const error = yield* Effect.flip(
				execClickHouse(cfg, "SELECT 1").pipe(
					Effect.provide(FetchHttpClient.layer),
					Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
				),
			)
			assert.instanceOf(error, ClickHouseExecError)
			assert.include(error.message, "exceeded")
			assert.isBelow(pulls, 200)
		}),
	)

	it.effect("treats a bodyless 204 DDL response as an empty string", () =>
		Effect.gen(function* () {
			const fetchImpl: typeof fetch = async () => new Response(null, { status: 204 })

			const text = yield* execClickHouse(
				cfg,
				"CREATE TABLE IF NOT EXISTS t (a UInt8) ENGINE = Memory",
			).pipe(
				Effect.provide(FetchHttpClient.layer),
				Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
			)
			assert.strictEqual(text, "")
		}),
	)

	it.effect("preserves the HTTP status on a bodyless non-2xx error response", () =>
		Effect.gen(function* () {
			const fetchImpl: typeof fetch = async () => new Response(null, { status: 502 })

			const error = yield* Effect.flip(
				execClickHouse(cfg, "SELECT 1").pipe(
					Effect.provide(FetchHttpClient.layer),
					Effect.provideService(FetchHttpClient.Fetch, fetchImpl),
				),
			)
			assert.instanceOf(error, ClickHouseExecError)
			assert.strictEqual(error.status, 502)
		}),
	)
})
