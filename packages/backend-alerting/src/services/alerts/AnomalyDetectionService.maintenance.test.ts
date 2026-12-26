import { describe, expect, it } from "@effect/vitest"
import { afterEach } from "vitest"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertRules } from "@maple/db/tables"
import { AlertRuleId, OrgId, UserId } from "@maple/domain/http"
import { Clock, ConfigProvider, Effect, Layer, Schema, Array as Arr } from "effect"
import { CacheBackend, EdgeCacheService, makeMemoryBackend } from "@maple/cache"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import { cleanupTestDbs, createTestDb, executeSql, type TestDb } from "@maple/backend-testing/test-pglite"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { AnomalyDetectionService } from "./AnomalyDetectionService"
import { InvestigationStarter } from "@maple/backend-errors/InvestigationStarter"
import { defaultAnomalyRuleFields } from "./anomaly/anomaly-rule"
import { stubCompiledQuery } from "./alerts-warehouse-test-support"

const ORG = Schema.decodeSync(OrgId)("org_anomaly_maintenance")
const USER = Schema.decodeSync(UserId)("user_1")
const HOUR_MS = 60 * 60_000
const DAY_MS = 24 * HOUR_MS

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

const goldenRow = (hourMs: number, errorCount: number) => ({
	hour: formatWarehouseDateTime(hourMs),
	serviceName: "payments",
	deploymentEnv: "production",
	requestCount: 1000,
	errorCount,
	p95Ms: 100,
})

/**
 * The hours the baseline windows read over the last 7 days: the four most recent days ran
 * a 30% error rate under maintenance, the three before were at 1%. The current window runs at 20%.
 */
const makeLayer = (testDb: TestDb, currentHourStartMs: number) => {
	const baseline = Arr.flatMap(Arr.range(1, 7), (day) =>
		Arr.map([-2, -1, 0, 1], (offset) =>
			goldenRow(currentHourStartMs - day * DAY_MS + offset * HOUR_MS, day <= 4 ? 300 : 10),
		),
	)
	const warehouse = makeWarehouseServiceStub({
		crossOrgQuery: (_tenant, compiled) =>
			compiledQueryOf(compiled)
				.decodeRows([{ orgId: ORG }])
				.pipe(Effect.orDie),
		compiledQuery: stubCompiledQuery((options) =>
			Effect.succeed(
				options?.context === "anomalyTraceSignalsBaseline"
					? baseline
					: options?.context === "anomalyTraceSignalsCurrent"
						? [goldenRow(currentHourStartMs, 200)]
						: [],
			),
		),
	})
	return Layer.effect(AnomalyDetectionService, AnomalyDetectionService.make).pipe(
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
}

const seedSettings = (testDb: TestDb) =>
	executeSql(
		testDb,
		`INSERT INTO anomaly_detector_settings (org_id, enabled, sensitivity, muted_signals_json, created_at, updated_at)
		 VALUES ($1, true, 'normal', '[]'::jsonb, now(), now())`,
		[ORG],
	)

interface Occurrence {
	readonly matchers: Record<string, unknown>
	readonly excludeFromBaselines?: boolean
	/** A plain silence, not one a maintenance window wrote. */
	readonly plain?: boolean
}

/**
 * The silence a maintenance occurrence over the four maintenance days left behind. No window
 * row exists: the window was deleted since, and its history must still hold.
 */
const seedOccurrence = (testDb: TestDb, currentHourStartMs: number, occurrence: Occurrence) =>
	executeSql(
		testDb,
		`INSERT INTO alert_silences
		   (id, org_id, reason, matchers_json, starts_at, ends_at, maintenance_window_id,
		    exclude_from_baselines, created_at, updated_at, created_by, updated_by)
		 VALUES ('1b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80', $1, 'Maintenance: Migrations', $2::jsonb,
		         to_timestamp($3 / 1000.0), to_timestamp($4 / 1000.0), $5, $6, now(), now(), 'user_1', 'user_1')`,
		[
			ORG,
			JSON.stringify(occurrence.matchers),
			currentHourStartMs - 4 * DAY_MS - 2 * HOUR_MS,
			currentHourStartMs - DAY_MS + 2 * HOUR_MS,
			occurrence.plain === true ? null : "0b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80",
			occurrence.excludeFromBaselines ?? true,
		],
	)

const errorRateState = (testDb: TestDb) =>
	testDb.pglite.query<{ last_status: string; baseline_median: number }>(
		`SELECT last_status, baseline_median FROM anomaly_detector_states
		 WHERE org_id = $1 AND detector_key = 'error_rate:production:payments'`,
		[ORG],
	)

const runWith = (occurrence: Occurrence | null) =>
	Effect.gen(function* () {
		const testDb = createTestDb(createdDbs)
		const nowMs = yield* Clock.currentTimeMillis
		const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS
		yield* Effect.promise(() => seedSettings(testDb))
		if (occurrence !== null)
			yield* Effect.promise(() => seedOccurrence(testDb, currentHourStartMs, occurrence))
		yield* AnomalyDetectionService.use((service) => service.runTick).pipe(
			Effect.provide(makeLayer(testDb, currentHourStartMs)),
		)
		const result = yield* Effect.promise(() => errorRateState(testDb))
		return result.rows[0]
	})

describe("AnomalyDetectionService maintenance baseline exclusion", () => {
	it.live("leaves a past occurrence's hours out of the baseline, even after its window is gone", () =>
		Effect.gen(function* () {
			const state = yield* runWith({ matchers: { services: ["payments"] } })
			expect(state).toMatchObject({ last_status: "breached", baseline_median: 0.01 })
		}),
	)
})

/** Incidents open after one breaching tick, for a series whose first breach was `gapMs` ago. */
const openedAfterEarlierBreach = (gapMs: number) =>
	Effect.gen(function* () {
		const testDb = createTestDb(createdDbs)
		const nowMs = yield* Clock.currentTimeMillis
		const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS
		yield* Effect.promise(() => seedSettings(testDb))
		yield* Effect.promise(() =>
			seedOccurrence(testDb, currentHourStartMs, { matchers: { services: ["payments"] } }),
		)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`INSERT INTO anomaly_detector_states
				   (org_id, detector_key, signal_type, service_name, deployment_env, consecutive_breaches,
				    consecutive_healthy, last_status, last_evaluated_at, updated_at)
				 VALUES ($1, 'error_rate:production:payments', 'error_rate', 'payments', 'production', 1,
				         0, 'breached', to_timestamp($2 / 1000.0), to_timestamp($2 / 1000.0))`,
				[ORG, nowMs - gapMs],
			),
		)
		yield* AnomalyDetectionService.use((service) => service.runTick).pipe(
			Effect.provide(makeLayer(testDb, currentHourStartMs)),
		)
		const opened = yield* Effect.promise(() =>
			testDb.pglite.query(`SELECT id FROM anomaly_incidents WHERE org_id = $1`, [ORG]),
		)
		return opened.rows.length
	})

describe("AnomalyDetectionService breach streaks", () => {
	it.live("starts the streak over when the series went unevaluated in between", () =>
		Effect.gen(function* () {
			expect(yield* openedAfterEarlierBreach(5 * 60_000)).toBe(1)
			expect(yield* openedAfterEarlierBreach(DAY_MS)).toBe(0)
		}),
	)
})

/** A live Maple AI Alerts scorer (past its 120m warmup, just reported) and an enabled routed destination. */
const seedLiveSmartAlerts = (testDb: TestDb, nowMs: number) =>
	Effect.gen(function* () {
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`INSERT INTO smart_alerts_shadow_state (org_id, processed_through, warmup_minutes, version, reported_at)
				 VALUES ($1, to_timestamp($2 / 1000.0), 120, 'v1', to_timestamp($2 / 1000.0))`,
				[ORG, nowMs],
			),
		)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`INSERT INTO alert_destinations
				   (id, org_id, name, type, enabled, config_json, secret_ciphertext, secret_iv, secret_tag,
				    created_at, updated_at, created_by, updated_by)
				 VALUES ('00000000-0000-4000-8000-000000000001', $1, 'Pager', 'webhook', true,
				         '{"summary":"Webhook","channelLabel":null}', '', '', '', now(), now(), 'user_1', 'user_1')`,
				[ORG],
			),
		)
		yield* Effect.promise(() =>
			executeSql(
				testDb,
				`INSERT INTO smart_alerts_settings (org_id, page_destination_ids_json, warning_destination_ids_json, updated_at, updated_by)
				 VALUES ($1, '["00000000-0000-4000-8000-000000000001"]'::jsonb, '[]'::jsonb, now(), 'user_1')`,
				[ORG],
			),
		)
	})

/** Ticks a handed-over org that has the default anomaly rule and one of its own on `serviceName`. */
const evaluatedWithCustomRule = (rule: { readonly serviceName: string; readonly enabled: boolean }) =>
	Effect.gen(function* () {
		const testDb = createTestDb(createdDbs)
		const nowMs = yield* Clock.currentTimeMillis
		yield* Effect.promise(() => seedSettings(testDb))
		yield* seedLiveSmartAlerts(testDb, nowMs)
		const row = (id: string, name: string) => ({
			...defaultAnomalyRuleFields(ORG, name),
			id: AlertRuleId.make(id),
			lastScheduledAt: null,
			createdAt: nowMs,
			updatedAt: nowMs,
			createdBy: USER,
			updatedBy: USER,
		})
		yield* Database.use((database) =>
			database.execute((db) =>
				db.run(
					PG.insertInto(AlertRules).values([
						row("00000000-0000-4000-8000-000000000011", "Anomaly detection"),
						{
							...row("00000000-0000-4000-8000-000000000012", "Our anomalies"),
							serviceNamesJson: [rule.serviceName],
							enabled: rule.enabled,
						},
					]),
				),
			),
		).pipe(Effect.provide(testDb.layer))
		yield* AnomalyDetectionService.use((service) => service.runTick).pipe(
			Effect.provide(makeLayer(testDb, Math.floor(nowMs / HOUR_MS) * HOUR_MS)),
		)
		return (yield* Effect.promise(() => errorRateState(testDb))).rows
	})

describe("AnomalyDetectionService Maple AI Alerts handover", () => {
	it.live("keeps detecting for the org's own anomaly rules, only inside their scope", () =>
		Effect.gen(function* () {
			expect(yield* evaluatedWithCustomRule({ serviceName: "payments", enabled: true })).toHaveLength(1)
			expect(yield* evaluatedWithCustomRule({ serviceName: "checkout", enabled: true })).toEqual([])
			expect(yield* evaluatedWithCustomRule({ serviceName: "payments", enabled: false })).toEqual([])
		}),
	)

	it.live(
		"skips legacy detection while resolving open legacy incidents during live handover, and resumes once stale or unrouted",
		() =>
			Effect.gen(function* () {
				const testDb = createTestDb(createdDbs)
				const nowMs = yield* Clock.currentTimeMillis
				const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS
				yield* Effect.promise(() => seedSettings(testDb))
				yield* seedLiveSmartAlerts(testDb, nowMs)
				// Seed an existing open legacy anomaly whose series went silent so the no-data sweep resolves it.
				const staleTriggeredMs = nowMs - 6 * HOUR_MS
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO anomaly_incidents
						   (id, org_id, detector_key, signal_type, service_name, deployment_env,
						    status, severity, opened_value, baseline_median, baseline_sigma, threshold_value,
						    last_observed_value, last_sample_count, first_triggered_at, last_triggered_at,
						    dedupe_key, created_at, updated_at)
						 VALUES ('2b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80', $1, 'error_rate:production:legacy-svc',
						         'error_rate', 'legacy-svc', 'production', 'open', 'warning',
						         0.2, 0.01, 0.005, 0.05, 0.2, 100,
						         to_timestamp($2 / 1000.0), to_timestamp($2 / 1000.0),
						         'anomaly:legacy-svc', now(), now())`,
						[ORG, staleTriggeredMs],
					),
				)

				const layer = makeLayer(testDb, currentHourStartMs)
				// 1. Live handover: skips new legacy detection, still runs no-data sweep for open legacy incidents.
				yield* AnomalyDetectionService.use((service) => service.runTick).pipe(Effect.provide(layer))
				const duringHandover = yield* Effect.promise(() => errorRateState(testDb))
				expect(duringHandover.rows).toHaveLength(0)
				const resolvedLegacy = yield* Effect.promise(() =>
					testDb.pglite.query<{ status: string }>(
						`SELECT status FROM anomaly_incidents WHERE id = '2b8f7c1e-2f61-4f1e-9d2a-3c4b5d6e7f80'`,
					),
				)
				expect(resolvedLegacy.rows[0]?.status).toBe("resolved")

				// 2. Age reported_at past the 15-minute cutoff: legacy detection resumes on the next tick.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`UPDATE smart_alerts_shadow_state
						 SET reported_at = to_timestamp($2 / 1000.0)
						 WHERE org_id = $1`,
						[ORG, nowMs - 20 * 60_000],
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`UPDATE anomaly_detector_settings SET last_tick_at = null WHERE org_id = $1`,
						[ORG],
					),
				)
				yield* AnomalyDetectionService.use((service) => service.runTick).pipe(Effect.provide(layer))
				const afterStale = yield* Effect.promise(() => errorRateState(testDb))
				expect(afterStale.rows).toHaveLength(1)
			}),
	)

	it.live(
		"keeps legacy detection active while Maple AI Alerts is warming up or only references deleted destinations",
		() =>
			Effect.gen(function* () {
				const testDb = createTestDb(createdDbs)
				const nowMs = yield* Clock.currentTimeMillis
				const currentHourStartMs = Math.floor(nowMs / HOUR_MS) * HOUR_MS
				yield* Effect.promise(() => seedSettings(testDb))
				// Past warmup and recent report, but the saved destination id does not exist in alert_destinations.
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO smart_alerts_shadow_state (org_id, processed_through, warmup_minutes, version, reported_at)
						 VALUES ($1, to_timestamp($2 / 1000.0), 120, 'v1', to_timestamp($2 / 1000.0))`,
						[ORG, nowMs],
					),
				)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						`INSERT INTO smart_alerts_settings (org_id, page_destination_ids_json, warning_destination_ids_json, updated_at, updated_by)
						 VALUES ($1, '["00000000-0000-4000-8000-000000000099"]'::jsonb, '[]'::jsonb, now(), 'user_1')`,
						[ORG],
					),
				)
				const layer = makeLayer(testDb, currentHourStartMs)
				yield* AnomalyDetectionService.use((service) => service.runTick).pipe(Effect.provide(layer))
				const evaluated = yield* Effect.promise(() => errorRateState(testDb))
				expect(evaluated.rows).toHaveLength(1)
			}),
	)
})
