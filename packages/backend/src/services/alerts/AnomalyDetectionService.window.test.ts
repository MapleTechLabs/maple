import { describe, expect, it } from "@effect/vitest"
import { afterEach } from "vitest"
import {
	AnomalyDetectorSettingsUpdateRequest,
	AnomalyIncidentId,
	OrgId,
	UserId,
	WarehouseConfigError,
	WarehouseSchemaDriftError,
} from "@maple/domain/http"
import {
	Number as Num,
	Clock,
	ConfigProvider,
	Effect,
	Layer,
	Record,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { TestClock } from "effect/testing"
import { CacheBackend, EdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { Env } from "@maple/backend/platform/Env"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend/testing/test-pglite"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend/services/org/OrgClickHouseRuntimeConfig"
import { makeWarehouseServiceStub } from "@maple/backend/testing/warehouse-test-support"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { AnomalyDetectionService } from "./AnomalyDetectionService"
import { InvestigationStarter } from "@maple/backend/services/errors/InvestigationStarter"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import type { WarehouseQueryServiceApi } from "@maple/backend/services/warehouse/WarehouseQueryService"
import { stubCompiledQuery } from "./alerts-warehouse-test-support"

const ORG = Schema.decodeSync(OrgId)("org_anomaly_window")
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS
const ENVS = ["production", "staging"] as const

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const configLive = ConfigProvider.layer(
	ConfigProvider.fromUnknown({
		PORT: "3472",
		TINYBIRD_HOST: "https://maple-managed.tinybird.co",
		TINYBIRD_TOKEN: "managed-token",
		MAPLE_AUTH_MODE: "self_hosted",
		MAPLE_ROOT_PASSWORD: "test-root-password",
		MAPLE_DEFAULT_ORG_ID: "default",
		MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
		MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "lookup-key",
		MAPLE_INGEST_PUBLIC_URL: "http://127.0.0.1:3474",
		MAPLE_APP_BASE_URL: "http://127.0.0.1:3471",
	}),
)

const row = (deploymentEnv: string, hourMs: number, requestCount: number, errorCount: number) => ({
	hour: formatWarehouseDateTime(hourMs),
	serviceName: "payments",
	deploymentEnv,
	requestCount,
	errorCount,
	p95Ms: 100,
})

interface Scenario {
	readonly includedEnvironments: ReadonlyArray<string>
	/**
	 * The rollups the cluster has: `operations` is every table; `minutely` lacks
	 * `service_operations_minutely` only; `counters` has operations rollups without span-kind
	 * counters; `overview` lacks them; `hourly` also lacks `service_overview_minutely`.
	 */
	readonly rollups: "operations" | "minutely" | "counters" | "overview" | "hourly"
	/** Scheduled ticks to run in the same hour; defaults to one. */
	readonly ticks?: number
	/** Save `includedEnvironments` through `updateSettings` instead of seeding the row. */
	readonly viaSettingsUpdate?: boolean
}

const makeLayer = (testDb: TestDb, warehouse: WarehouseQueryServiceApi) =>
	Layer.effect(AnomalyDetectionService, AnomalyDetectionService.make).pipe(
		Layer.provide(InvestigationStarter.layer),
		Layer.provide(
			Layer.mergeAll(Layer.succeed(WarehouseQueryService, warehouse), OrgClickHouseRuntimeConfig.layer),
		),
		Layer.provide(
			Layer.mergeAll(
				testDb.layer,
				EdgeCacheService.layer.pipe(
					Layer.provide(Layer.succeed(CacheBackend, CacheBackend.of(makeMemoryBackend()))),
				),
				Env.layer.pipe(Layer.provide(configLive)),
			),
		),
		Layer.provide(configLive),
	)

/** A week at 1% errors in both environments; the last 60 minutes run at 20%. */
const run = (scenario: Scenario) =>
	Effect.gen(function* () {
		const testDb = createTestDb(createdDbs)
		const nowMs = yield* Clock.currentTimeMillis
		const hourStart = Math.floor(nowMs / HOUR_MS) * HOUR_MS
		const contexts: string[] = []
		const baseline = Arr.flatMap(ENVS, (env) =>
			Arr.flatMap(Arr.range(1, 7), (day) =>
				Arr.map([-2, -1, 0, 1], (offset) =>
					row(env, hourStart - day * DAY_MS + offset * HOUR_MS, 1000, 10),
				),
			),
		)
		const elapsed = (nowMs - hourStart) / HOUR_MS
		const warehouse = makeWarehouseServiceStub({
			crossOrgQuery: (_tenant, compiled) =>
				compiledQueryOf(compiled)
					.decodeRows([{ orgId: ORG }])
					.pipe(Effect.orDie),
			compiledQuery: stubCompiledQuery((options) => {
				const context = options?.context ?? ""
				contexts.push(context)
				const missing = (table: string) =>
					Effect.fail(
						new WarehouseConfigError({
							message: `Table default.${table} does not exist`,
							pipeName: context,
							clickhouseType: "UNKNOWN_TABLE",
						}),
					)
				if (
					scenario.rollups === "counters" &&
					(context === "anomalyTraceSignalsBaseline" || context === "anomalyTraceSignalsCurrent")
				) {
					return Effect.fail(
						new WarehouseSchemaDriftError({
							message: "Unknown expression identifier `ClassifiedSpanCount`",
							pipeName: context,
							clickhouseType: "UNKNOWN_IDENTIFIER",
						}),
					)
				}
				if (
					scenario.rollups !== "operations" &&
					scenario.rollups !== "minutely" &&
					context === "anomalyTraceSignalsBaseline"
				) {
					return missing("service_operations_hourly")
				}
				if (scenario.rollups !== "operations" && context === "anomalyTraceSignalsCurrent") {
					return missing("service_operations_minutely")
				}
				if (scenario.rollups === "hourly" && context === "anomalyEntrySignalsCurrent") {
					return missing("service_overview_minutely")
				}
				const rows =
					context === "anomalyTraceSignalsBaseline" || context === "anomalyEntrySignalsBaseline"
						? baseline
						: context === "anomalyTraceSignalsCurrent" || context === "anomalyEntrySignalsCurrent"
							? Arr.map(ENVS, (env) => row(env, hourStart, 1000, 200))
							: context === "anomalyEntrySignalsCurrentHourly"
								? Arr.flatMap(ENVS, (env) => [
										row(env, hourStart - HOUR_MS, 1000, 200),
										row(
											env,
											hourStart,
											Num.ReducerMax.combine(1, Num.round(1000 * elapsed, 0)),
											Num.ReducerMax.combine(1, Num.round(200 * elapsed, 0)),
										),
									])
								: []
				return Effect.succeed(rows)
			}),
		})
		const layer = makeLayer(testDb, warehouse)
		if (scenario.viaSettingsUpdate !== true) {
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO anomaly_detector_settings
					   (org_id, enabled, sensitivity, muted_signals_json, included_environments_json, created_at, updated_at)
					 VALUES ($1, true, 'normal', '[]'::jsonb, $2::jsonb, now(), now())`,
					[ORG, JSON.stringify(scenario.includedEnvironments)],
				),
			)
		}
		const saved = yield* AnomalyDetectionService.use((service) =>
			Effect.gen(function* () {
				const settings =
					scenario.viaSettingsUpdate === true
						? yield* service.updateSettings(
								ORG,
								Schema.decodeSync(UserId)("user_window_test"),
								new AnomalyDetectorSettingsUpdateRequest({
									includedEnvironments: scenario.includedEnvironments,
								}),
							)
						: yield* service.getSettings(ORG)
				// Each tick releases the org lock, as a later tick past its TTL would find it.
				yield* Effect.forEach(
					Arr.range(1, scenario.ticks ?? 1),
					() =>
						service.runTick.pipe(
							Effect.andThen(
								Effect.promise(() =>
									executeSql(
										testDb,
										"UPDATE anomaly_detector_settings SET last_tick_at = NULL",
									),
								),
							),
						),
					{ discard: true },
				)
				return settings.includedEnvironments
			}),
		).pipe(Effect.provide(layer))
		const states = yield* Effect.promise(() =>
			testDb.pglite.query<{ deployment_env: string; last_status: string }>(
				`SELECT deployment_env, last_status FROM anomaly_detector_states
				 WHERE org_id = $1 AND signal_type = 'error_rate'`,
				[ORG],
			),
		)
		return {
			saved,
			contexts,
			statusByEnv: Record.fromEntries(
				Arr.map(states.rows, (r) => [r.deployment_env, r.last_status] as const),
			),
		}
	})

describe("AnomalyDetectionService current window and environments", () => {
	it.live("evaluates a non-production environment the org lists", () =>
		Effect.gen(function* () {
			const { contexts, statusByEnv } = yield* run({
				includedEnvironments: ["staging"],
				rollups: "operations",
			})
			expect(statusByEnv).toEqual({ production: "breached", staging: "breached" })
			expect(contexts).not.toContain("anomalyEntrySignalsCurrent")
		}),
	)

	it.live("reads entry points on both sides on a cluster without the operations rollups", () =>
		Effect.gen(function* () {
			const { contexts, statusByEnv } = yield* run({ includedEnvironments: [], rollups: "overview" })
			expect(contexts).toContain("anomalyEntrySignalsBaseline")
			expect(contexts).toContain("anomalyEntrySignalsCurrent")
			expect(statusByEnv).toEqual({ production: "breached" })
		}),
	)

	it.live("reads entry points when the operations rollups predate the span-kind counters", () =>
		Effect.gen(function* () {
			const { contexts, statusByEnv } = yield* run({ includedEnvironments: [], rollups: "counters" })
			expect(contexts).toContain("anomalyEntrySignalsBaseline")
			expect(contexts).toContain("anomalyEntrySignalsCurrent")
			expect(statusByEnv).toEqual({ production: "breached" })
		}),
	)

	it.live("compares entry points on both sides when only the minutely request rollup is missing", () =>
		Effect.gen(function* () {
			const { contexts, statusByEnv } = yield* run({ includedEnvironments: [], rollups: "minutely" })
			expect(contexts).toContain("anomalyTraceSignalsBaseline")
			expect(contexts).toContain("anomalyEntrySignalsCurrent")
			expect(contexts).toContain("anomalyEntrySignalsBaseline")
			expect(statusByEnv).toEqual({ production: "breached" })
		}),
	)

	it.live("caches the entry-point baseline for the rest of the hour", () =>
		Effect.gen(function* () {
			const { contexts } = yield* run({ includedEnvironments: [], rollups: "overview", ticks: 2 })
			expect(Arr.filter(contexts, (c) => c === "anomalyEntrySignalsCurrent")).toHaveLength(2)
			expect(Arr.filter(contexts, (c) => c === "anomalyEntrySignalsBaseline")).toHaveLength(1)
		}),
	)

	it.live("reads the current window from hourly rows on a cluster without the minutely table", () =>
		Effect.gen(function* () {
			const { contexts, statusByEnv } = yield* run({ includedEnvironments: [], rollups: "hourly" })
			expect(contexts).toContain("anomalyEntrySignalsCurrentHourly")
			expect(statusByEnv).toEqual({ production: "breached" })
		}),
	)
})

/** The `Hour >= '…'` lower bound of a compiled chart query, in epoch ms. */
const queryStartMs = (sql: string): number => {
	const bound = /Hour >= '([0-9-]+ [0-9:]+)'/.exec(sql)?.[1]
	return bound === undefined ? Number.NaN : Date.parse(`${Str.replace(" ", "T")(bound)}Z`)
}

describe("AnomalyDetectionService incident chart", () => {
	it.effect("plots zero for the in-progress hour when the last 60 minutes saw no traffic", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(createdDbs)
			yield* TestClock.setTime(Date.parse("2026-11-16T10:30:00Z"))
			const hourStart = Date.parse("2026-11-16T10:00:00Z")
			const incidentId = Schema.decodeSync(AnomalyIncidentId)("00000000-0000-4000-8000-000000000073")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO anomaly_incidents
					   (id, org_id, detector_key, signal_type, service_name, deployment_env, status, severity,
					    opened_value, baseline_median, baseline_sigma, threshold_value, last_observed_value,
					    last_sample_count, first_triggered_at, last_triggered_at, triage_status, dedupe_key,
					    fingerprints_json, reopen_count, created_at, updated_at)
					 VALUES ($1, $2, 'throughput:production:payments', 'throughput', 'payments', 'production',
					         'open', 'warning', 1, 100, 10, 5, 1, 60, to_timestamp($3 / 1000.0),
					         to_timestamp($3 / 1000.0), 'none', $1, '[]'::jsonb, 0, now(), now())`,
					[incidentId, ORG, hourStart - HOUR_MS],
				),
			)
			const warehouse = makeWarehouseServiceStub({
				compiledQuery: stubCompiledQuery((options) =>
					Effect.succeed(
						options?.context === "anomalyTraceSignalTimeseries"
							? [
									{
										hour: formatWarehouseDateTime(hourStart - HOUR_MS),
										requestCount: 6000,
										errorCount: 0,
										p95Ms: 100,
									},
								]
							: [],
					),
				),
			})
			const series = yield* AnomalyDetectionService.use((service) =>
				service.getIncidentTimeseries(systemTenant(ORG, ALERTING_SYSTEM_USER_ID), incidentId, {}),
			).pipe(Effect.provide(makeLayer(testDb, warehouse)))
			expect(Arr.map(series.buckets, (b) => [b.bucket, b.value, b.sampleCount])).toEqual([
				["2026-11-16T09:00:00.000Z", 100, 6000],
				["2026-11-16T10:00:00.000Z", 0, 0],
			])
		}),
	)

	it.effect("plots entry-point history when the live window falls back to entry points", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(createdDbs)
			yield* TestClock.setTime(Date.parse("2026-11-16T10:30:00Z"))
			const hourStart = Date.parse("2026-11-16T10:00:00Z")
			const incidentId = Schema.decodeSync(AnomalyIncidentId)("00000000-0000-4000-8000-000000000074")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO anomaly_incidents
					   (id, org_id, detector_key, signal_type, service_name, deployment_env, status, severity,
					    opened_value, baseline_median, baseline_sigma, threshold_value, last_observed_value,
					    last_sample_count, first_triggered_at, last_triggered_at, triage_status, dedupe_key,
					    fingerprints_json, reopen_count, created_at, updated_at)
					 VALUES ($1, $2, 'throughput:production:payments', 'throughput', 'payments', 'production',
					         'open', 'warning', 1, 100, 10, 5, 1, 60, to_timestamp($3 / 1000.0),
					         to_timestamp($3 / 1000.0), 'none', $1, '[]'::jsonb, 0, now(), now())`,
					[incidentId, ORG, hourStart - HOUR_MS],
				),
			)
			const warehouse = makeWarehouseServiceStub({
				compiledQuery: stubCompiledQuery((options) => {
					const context = options?.context ?? ""
					// Only the minutely request rollup is missing.
					if (context === "anomalyTraceSignalsCurrent") {
						return Effect.fail(
							new WarehouseConfigError({
								message: "Table default.service_operations_minutely does not exist",
								pipeName: context,
								clickhouseType: "UNKNOWN_TABLE",
							}),
						)
					}
					const hourly = (requestCount: number) => [
						{
							hour: formatWarehouseDateTime(hourStart - HOUR_MS),
							requestCount,
							errorCount: 0,
							p95Ms: 100,
						},
					]
					return Effect.succeed(
						context === "anomalyTraceSignalTimeseries"
							? hourly(6000)
							: context === "anomalyEntrySignalTimeseries"
								? hourly(3000)
								: [],
					)
				}),
			})
			const series = yield* AnomalyDetectionService.use((service) =>
				service.getIncidentTimeseries(systemTenant(ORG, ALERTING_SYSTEM_USER_ID), incidentId, {}),
			).pipe(Effect.provide(makeLayer(testDb, warehouse)))
			expect(Arr.map(series.buckets, (b) => [b.bucket, b.value, b.sampleCount])).toEqual([
				["2026-11-16T09:00:00.000Z", 50, 3000],
				["2026-11-16T10:00:00.000Z", 0, 0],
			])
		}),
	)

	it.effect("draws the live error-log point from the previous hour when this hour has no logs yet", () =>
		Effect.gen(function* () {
			const testDb = createTestDb(createdDbs)
			yield* TestClock.setTime(Date.parse("2026-11-16T10:30:00Z"))
			const hourStart = Date.parse("2026-11-16T10:00:00Z")
			const incidentId = Schema.decodeSync(AnomalyIncidentId)("00000000-0000-4000-8000-000000000072")
			yield* Effect.promise(() =>
				executeSql(
					testDb,
					`INSERT INTO anomaly_incidents
					   (id, org_id, detector_key, signal_type, service_name, deployment_env, status, severity,
					    opened_value, baseline_median, baseline_sigma, threshold_value, last_observed_value,
					    last_sample_count, first_triggered_at, last_triggered_at, triage_status, dedupe_key,
					    fingerprints_json, reopen_count, created_at, updated_at)
					 VALUES ($1, $2, 'log_volume:production:payments', 'log_volume', 'payments', 'production',
					         'open', 'warning', 1, 1, 1, 1, 1, 60, to_timestamp($3 / 1000.0),
					         to_timestamp($3 / 1000.0), 'none', $1, '[]'::jsonb, 0, now(), now())`,
					[incidentId, ORG, hourStart - HOUR_MS],
				),
			)
			const warehouse = makeWarehouseServiceStub({
				compiledQuery: stubCompiledQuery((options, _tenant, sql) =>
					Effect.succeed(
						// Like the real query, the 09:00 row comes back only when the range starts by 09:00.
						options?.context === "anomalyLogVolumeTimeseries" &&
							queryStartMs(sql()) <= hourStart - HOUR_MS
							? [{ hour: formatWarehouseDateTime(hourStart - HOUR_MS), errorLogCount: 60 }]
							: [],
					),
				),
			})
			const series = yield* AnomalyDetectionService.use((service) =>
				service.getIncidentTimeseries(systemTenant(ORG, ALERTING_SYSTEM_USER_ID), incidentId, {}),
			).pipe(Effect.provide(makeLayer(testDb, warehouse)))
			// Half of 09:00's 60 logs fall in the window 09:30 to 10:30, even when the chart starts at 10:20.
			const recent = yield* AnomalyDetectionService.use((service) =>
				service.getIncidentTimeseries(systemTenant(ORG, ALERTING_SYSTEM_USER_ID), incidentId, {
					startTime: "2026-11-16 10:20:00",
				}),
			).pipe(Effect.provide(makeLayer(testDb, warehouse)))
			expect(Arr.map(recent.buckets, (b) => b.sampleCount)).toEqual([30])
			expect(Arr.map(series.buckets, (b) => [b.bucket, b.value, b.sampleCount])).toEqual([
				["2026-11-16T09:00:00.000Z", 1, 60],
				["2026-11-16T10:00:00.000Z", 0.5, 30],
			])
		}),
	)
})
