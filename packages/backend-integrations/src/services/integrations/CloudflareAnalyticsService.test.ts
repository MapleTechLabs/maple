import { CloudflareFeatureSettingsRequest, IntegrationsValidationError } from "@maple/domain/http"
import {
	answeringCompiledQuery,
	type CompiledQueryCall,
} from "@maple/backend-testing/compiled-query-test-support"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { makeGate } from "@maple/backend-testing/gate"
import { nth } from "@maple/backend-testing/nth"
// SAFETY-FILE: JSON in this test is emitted by the fixture or unit under test before its fields are asserted.
import { randomUUID } from "node:crypto"
import { assert, describe, it } from "@effect/vitest"
import { OrgId, UserId } from "@maple/domain/http"
import { clickHouseSchemaVersion } from "@maple/domain/clickhouse"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	CloudflareAnalyticsState,
	type CloudflareAnalyticsStateInsert,
	CloudflareHyperdriveConfigs,
	CloudflareZoneSettings,
	OAuthConnections,
	OrgClickHouseSettings,
} from "@maple/db/tables"
import {
	Number as Num,
	Array as Arr,
	ConfigProvider,
	Effect,
	Layer,
	Option,
	Schema,
	Tracer,
	DateTime,
	Fiber,
	Record as Rec,
	String as Str,
} from "effect"
import type { Types } from "effect"

import { EdgeCacheService, MemoryCacheBackendLive } from "@maple/cache"
import { TestClock } from "effect/testing"
import { FetchHttpClient } from "effect/http"
import { parseSecretKeyring, sealSecret } from "@maple/backend-platform/SecretBox"
import { oauthAccessTokenSlot } from "@maple/backend-platform/secret-slots"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { useFreshTestDb, executeSql, queryFirstRow, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	WarehouseQueryService,
	type WarehouseQueryServiceApi,
} from "@maple/backend-core/warehouse/WarehouseQueryService"
import { createIntegrationSource, publicSourceId } from "@maple/backend-core/org/integration-sources"
import { SourceId } from "@maple/primitives"
import { CloudflareAnalyticsService, hasAnalyticsScopes } from "./CloudflareAnalyticsService"
import { CloudflareOAuthService } from "@maple/backend-integrations/oauth/CloudflareOAuthService"
import { OrgClickHouseRuntimeConfig } from "@maple/backend-core/org/OrgClickHouseRuntimeConfig"
import { OrgIngestKeysService } from "@maple/backend-core/org/OrgIngestKeysService"
import type { OtlpMetricsPayload } from "./cloudflare-analytics/otlp"

const freshDb = useFreshTestDb()

const asOrgId = Schema.decodeUnknownSync(OrgId)
const ORG = asOrgId("org_cf")
const ACCOUNT_ID = "acct-1"
const ZONE_ID = "zone-1"
const ZONE_NAME = "example.com"

/** Fixed test wall-clock: 2026-07-02T12:00:00Z. */
const T0 = Date.parse("2026-07-02T12:00:00Z")
const MIN = 60_000

const ANALYTICS_SCOPE =
	"account-settings.read account-analytics.read analytics.read zone.read workers-scripts.read"

const ENCRYPTION_KEY_B64 = Buffer.alloc(32, 7).toString("base64")

const baseConfig = {
	PORT: "3472",
	TINYBIRD_HOST: "https://api.tinybird.co",
	TINYBIRD_TOKEN: "test-token",
	MAPLE_AUTH_MODE: "self_hosted",
	MAPLE_ROOT_PASSWORD: "test-root-password",
	MAPLE_DEFAULT_ORG_ID: "default",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: ENCRYPTION_KEY_B64,
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
	MAPLE_INGEST_PUBLIC_URL: "https://ingest.example.com",
	CLOUDFLARE_OAUTH_CLIENT_ID: "cf-client-id",
}

const jsonResponse = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const BUCKET = "2026-07-02T11:35:00Z"

const zoneFixture = {
	id: ZONE_ID,
	name: ZONE_NAME,
	status: "active",
	account: { id: ACCOUNT_ID, name: "Test Account" },
	activated_on: "2025-01-01T00:00:00Z",
	created_on: "2025-01-01T00:00:00Z",
	development_mode: 0,
	meta: {},
	modified_on: "2025-01-01T00:00:00Z",
	name_servers: ["ns1.example.com"],
	original_dnshost: null,
	original_name_servers: null,
	original_registrar: null,
	owner: { id: null, name: null, type: null },
	plan: { id: "free", name: "Free" },
	paused: false,
	type: "full",
}

const settingsData = {
	viewer: {
		zones: [
			{
				zoneTag: ZONE_ID,
				settings: {
					httpRequestsAdaptiveGroups: {
						enabled: true,
						// 2h retention keeps the first-poll backfill to a couple of windows.
						notOlderThan: 7200,
						maxDuration: 3600,
						availableFields: ["edgeTimeToFirstByteMsP50", "count"],
					},
				},
			},
		],
		accounts: [
			{
				settings: {
					workersInvocationsAdaptive: {
						enabled: true,
						notOlderThan: 7200,
						maxDuration: 3600,
						availableFields: ["cpuTimeP50", "requests"],
					},
				},
			},
		],
	},
}

const httpData = {
	viewer: {
		zones: [
			{
				zoneTag: ZONE_ID,
				groups: [
					{
						count: 10,
						avg: { sampleInterval: 10 },
						sum: { edgeResponseBytes: 5000, visits: 8 },
						dimensions: {
							datetimeFiveMinutes: BUCKET,
							cacheStatus: "hit",
							edgeResponseStatus: 200,
						},
					},
				],
				latency: [
					{
						count: 10,
						quantiles: {
							edgeTimeToFirstByteMsP50: 42,
							edgeTimeToFirstByteMsP95: 180,
							edgeTimeToFirstByteMsP99: 400,
							originResponseDurationMsP50: 12,
							originResponseDurationMsP95: 90,
							originResponseDurationMsP99: 300,
						},
						dimensions: { datetimeFiveMinutes: BUCKET },
					},
				],
			},
		],
	},
}

const workersData = {
	viewer: {
		accounts: [
			{
				invocations: [
					{
						sum: { requests: 42, errors: 2, subrequests: 5 },
						quantiles: {
							cpuTimeP50: 1500,
							cpuTimeP99: 9000,
							durationP50: 0.002,
							durationP99: 0.05,
						},
						dimensions: {
							datetimeFiveMinutes: BUCKET,
							scriptName: "my-worker",
							status: "success",
						},
					},
				],
			},
		],
	},
}

interface OtlpCall {
	readonly authorization: string
	readonly payload: OtlpMetricsPayload
}

/** Wire-form Hyperdrive config as `GET /accounts/{id}/hyperdrive/configs` returns it. */
interface HyperdriveConfigFixture {
	readonly id: string
	readonly name: string
	readonly origin: Record<string, unknown>
}

interface FetchOptions {
	settingsData?: unknown
	zoneData?: unknown

	readonly zones?: ReadonlyArray<typeof zoneFixture>
	/**
	 * When set, the `/zones` listing serves only the zones of the account whose id appears
	 * in the request URL (the listing is account-filtered upstream) — multi-account tests.
	 */
	readonly zonesByAccount?: Record<string, ReadonlyArray<typeof zoneFixture>>
	readonly zonesStatus?: number
	/** Mutable so a test can switch Cloudflare's answer between polls. */
	graphqlErrors?: ReadonlyArray<{ message: string; path?: ReadonlyArray<string | number> }>
	/** Serve `graphqlErrors` only from this 0-based GraphQL call onward (default: every call). */
	readonly graphqlErrorsFromCall?: number
	/** Awaited before a GraphQL call is served, so a test can hold a poll mid-flight. */
	readonly onGraphql?: (call: number) => Promise<void>
	/** When set, counts every GraphQL call (settings and analytics documents). */
	readonly graphqlCalls?: { count: number }
	/** When set, every outbound request URL (Cloudflare and the ingest gateway) is captured here. */
	readonly requestUrls?: Array<string>
	/** Report only the first matching error per response, as Cloudflare may when it rejects early. */
	readonly graphqlFirstErrorOnly?: boolean
	/** When set, every outbound GraphQL document's `$start` is captured here, aligned with `graphqlQueries`. */
	readonly graphqlStarts?: Array<string>
	/** When set, every outbound GraphQL document is captured here (batching assertions). */
	readonly graphqlQueries?: Array<string>
	/** When set, the `$zoneTags` of every outbound GraphQL document are captured here. */
	readonly graphqlZoneTags?: Array<ReadonlyArray<string>>
	/** Live Worker scripts the REST enumeration returns (default: my-worker). */
	readonly workerScripts?: ReadonlyArray<{ id: string }>
	/** Hyperdrive configs the REST enumeration returns (default: none). Mutable so a test can change the upstream set between polls. */
	/** Serve this many synthetic active zones with real pagination (50/page). */
	zonesTotal?: number
	hyperdriveConfigs?: ReadonlyArray<HyperdriveConfigFixture>
	/** HTTP status for the hyperdrive listing (default 200). Mutable for per-poll failure injection. */
	hyperdriveStatus?: number
	/** When set, OTLP metrics POSTs to the ingest gateway (`/v1/metrics`) are captured here. */
	readonly otlpCalls?: Array<OtlpCall>
	/** HTTP status the mock gateway returns for `/v1/metrics` (default 200). Mutable between polls. */
	metricsStatus?: number
	/** Raw `/v1/metrics` response body served as HTML with a `cf-ray` header (an edge block page). */
	readonly metricsHtml?: string
}

/** Read the outbound request body regardless of how the HttpClient encodes it (string/bytes/stream). */
const readRequestBody = async (
	input: Parameters<typeof globalThis.fetch>[0],
	init?: RequestInit,
): Promise<string> => {
	if (init?.body != null) {
		if (typeof init.body === "string") return init.body
		return new Response(init.body as BodyInit).text()
	}
	return input instanceof Request ? input.text() : "{}"
}

/** A tracer that keeps every span, so a test can read what the poller annotated. */
const recordSpans = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	const named = (name: string) => Arr.filter(spans, (span) => span.name === name)
	return { tracer, named }
}

const spanFailed = (span: Tracer.NativeSpan) =>
	span.status._tag === "Ended" && span.status.exit._tag === "Failure"

/** Holds the first GraphQL call until `release()`; `reached` resolves once a poll is parked there. */
const gateFirstGraphql = () => {
	const released = makeGate()
	const reached = makeGate()
	return {
		reached: reached.promise,
		release: () => released.resolve(),
		onGraphql: (call: number) => {
			if (call !== 0) return Promise.resolve()
			reached.resolve()
			return released.promise
		},
	}
}

/** Read an outbound request header regardless of whether it's on the Request or the init. */
const readHeader = (
	input: Parameters<typeof globalThis.fetch>[0],
	init: RequestInit | undefined,
	name: string,
): string => {
	if (init?.headers) {
		const value = new Headers(init.headers).get(name)
		if (value != null) return value
	}
	if (input instanceof Request) {
		const value = input.headers.get(name)
		if (value != null) return value
	}
	return ""
}

const mockCloudflareFetch = (options: FetchOptions = {}): typeof globalThis.fetch => {
	const served = { graphql: 0 }
	return async (input, init) => {
		const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
		options.requestUrls?.push(url)
		if (Str.includes("/v1/metrics")(url)) {
			options.otlpCalls?.push({
				authorization: readHeader(input, init, "authorization"),
				payload: JSON.parse(await readRequestBody(input, init)) as OtlpMetricsPayload,
			})
			if (options.metricsHtml !== undefined) {
				return new Response(options.metricsHtml, {
					status: options.metricsStatus ?? 200,
					headers: { "content-type": "text/html", "cf-ray": "8d1f2e3a4b5c6d7e-FRA" },
				})
			}
			return jsonResponse({}, options.metricsStatus ?? 200)
		}
		if (Str.includes("/graphql")(url)) {
			const body = JSON.parse(await readRequestBody(input, init)) as {
				query: string
				variables?: { zoneTags?: ReadonlyArray<string>; start?: string }
			}
			options.graphqlQueries?.push(body.query)
			options.graphqlZoneTags?.push(body.variables?.zoneTags ?? [])
			options.graphqlStarts?.push(body.variables?.start ?? "")
			const call = served.graphql
			served.graphql += 1
			if (options.graphqlCalls) options.graphqlCalls.count += 1
			await options.onGraphql?.(call)
			// Like Cloudflare, an error on a selection only comes back while the document selects it.
			const errors =
				call >= (options.graphqlErrorsFromCall ?? 0)
					? Arr.filter(options.graphqlErrors ?? [], (error) => {
							const alias = Arr.findLast(
								error.path ?? [],
								(segment) => typeof segment === "string",
							)
							return Option.isNone(alias) || Str.includes(`${alias.value}:`)(body.query)
						})
					: []
			if (errors.length > 0) {
				return jsonResponse({
					data: null,
					errors: options.graphqlFirstErrorOnly ? Arr.take(errors, 1) : errors,
				})
			}
			if (Str.includes("MapleCfDatasetSettings")(body.query))
				return jsonResponse({ data: options.settingsData ?? settingsData })
			if (Str.includes("MapleCfZoneAnalytics")(body.query))
				return jsonResponse({ data: options.zoneData ?? httpData })
			if (Str.includes("MapleCfAccountAnalytics")(body.query))
				return jsonResponse({ data: workersData })
			return jsonResponse({ data: null, errors: [{ message: "unknown query" }] })
		}
		if (Str.includes("/hyperdrive/configs")(url)) {
			if (options.hyperdriveStatus !== undefined) {
				return jsonResponse(
					{
						success: false,
						errors: [{ code: 9109, message: "Invalid access token" }],
						messages: [],
						result: null,
					},
					options.hyperdriveStatus,
				)
			}
			const page = Number(new URL(url).searchParams.get("page") ?? "1")
			const configs = page === 1 ? (options.hyperdriveConfigs ?? []) : []
			return jsonResponse({
				success: true,
				errors: [],
				messages: [],
				result: configs,
				result_info: {
					count: configs.length,
					page,
					per_page: 50,
					total_count: options.hyperdriveConfigs?.length ?? 0,
				},
			})
		}
		if (Str.includes("/workers/scripts")(url)) {
			const page = Number(new URL(url).searchParams.get("page") ?? "1")
			const scripts = page === 1 ? (options.workerScripts ?? [{ id: "my-worker" }]) : []
			return jsonResponse({
				success: true,
				errors: [],
				messages: [],
				result: scripts,
				result_info: { count: scripts.length, page, per_page: 100, total_count: scripts.length },
			})
		}
		if (Str.includes("/zones")(url)) {
			if (options.zonesStatus !== undefined) {
				return jsonResponse(
					{
						success: false,
						errors: [{ code: 9109, message: "Invalid access token" }],
						messages: [],
						result: null,
					},
					options.zonesStatus,
				)
			}
			const page = Number(new URL(url).searchParams.get("page") ?? "1")
			if (options.zonesTotal != null) {
				const perPage = 50
				const start = (page - 1) * perPage
				const count = Num.ReducerMin.combine(
					perPage,
					Num.ReducerMax.combine(0, options.zonesTotal - start),
				)
				const synthetic = Array.from({ length: count }, (_, index) => ({
					...zoneFixture,
					id: `zone-${start + index}`,
					name: `z${start + index}.example.com`,
				}))
				return jsonResponse({
					success: true,
					errors: [],
					messages: [],
					result: synthetic,
					result_info: { count, page, per_page: perPage, total_count: options.zonesTotal },
				})
			}
			const forAccount =
				options.zonesByAccount == null
					? null
					: Option.match(
							Arr.findFirst(Rec.toEntries(options.zonesByAccount), ([accountId]) =>
								Str.includes(accountId)(url),
							),
							{ onNone: () => [], onSome: ([, zones]) => zones },
						)
			const zones = page === 1 ? (forAccount ?? options.zones ?? [zoneFixture]) : []
			return jsonResponse({
				success: true,
				errors: [],
				messages: [],
				result: zones,
				result_info: { count: zones.length, page, per_page: 50, total_count: zones.length },
			})
		}
		return jsonResponse({ success: false, errors: [], messages: [], result: null }, 404)
	}
}

interface CapturedIngest {
	datasource: string
	orgId: string
	rowCount: number
}

interface CompiledQueryStub {
	rows: ReadonlyArray<Record<string, unknown>>
	/** Rows served to the `cloudflareUsageStats` companion query (defaults to none). */
	statsRows?: ReadonlyArray<Record<string, unknown>>
	calls: Array<{
		sql: string
		orgId: string
		options: CompiledQueryCall["options"]
	}>
}

const makeWarehouseStub = (
	captured: CapturedIngest[],
	queryStub?: CompiledQueryStub,
): WarehouseQueryServiceApi =>
	makeWarehouseServiceStub({
		ingest: (tenant, datasource, rows) =>
			Effect.sync(() => {
				captured.push({ datasource, orgId: tenant.orgId, rowCount: rows.length })
			}),
		// Mirror the real executor: decode with the compiled query's own `decodeRows`, so a query's
		// row schema (the `CHNumber` coercion it derives from the SELECT) is exercised.
		compiledQuery: answeringCompiledQuery(({ tenant, sql, options }) => {
			queryStub?.calls.push({ sql, orgId: tenant.orgId, options })
			return (
				(options?.context === "cloudflareUsageStats" ? queryStub?.statsRows : queryStub?.rows) ?? []
			)
		}),
	})

const makeLayer = (
	testDb: TestDb,
	captured: CapturedIngest[],
	fetchOptions: FetchOptions = {},
	configOverrides: Record<string, string> = {},
	queryStub?: CompiledQueryStub,
) =>
	Layer.effect(CloudflareAnalyticsService, CloudflareAnalyticsService.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provideMerge(CloudflareOAuthService.layer),
		Layer.provideMerge(OrgIngestKeysService.layer),
		Layer.provideMerge(
			OrgClickHouseRuntimeConfig.layer.pipe(
				Layer.provide(EdgeCacheService.layer.pipe(Layer.provide(MemoryCacheBackendLive))),
			),
		),
		Layer.provideMerge(Layer.succeed(WarehouseQueryService, makeWarehouseStub(captured, queryStub))),
		Layer.provideMerge(testDb.layer),
		Layer.provideMerge(EnvTestLive),
		Layer.provideMerge(
			ConfigProvider.layer(ConfigProvider.fromUnknown({ ...baseConfig, ...configOverrides })),
		),
		Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, mockCloudflareFetch(fetchOptions))),
	)

/**
 * Insert the org's Cloudflare connection with a non-expiring encrypted access token. One grant
 * may cover several accounts — pass them all; the first is the row's principal.
 */
const seedConnection = (
	scope: string = ANALYTICS_SCOPE,
	accounts: Arr.NonEmptyReadonlyArray<{ id: string; name: string }> = [
		{ id: ACCOUNT_ID, name: "Test Account" },
	],
) =>
	Effect.gen(function* () {
		const database = yield* Database
		const keyring = yield* parseSecretKeyring(
			{ primary: ENCRYPTION_KEY_B64, decryptOnly: Option.none() },
			(message) => new IntegrationsValidationError({ message }),
		)
		const accessEnc = yield* sealSecret(
			keyring,
			oauthAccessTokenSlot,
			{ orgId: ORG, provider: "cloudflare" },
			"cf-access-token",
			(message) => new IntegrationsValidationError({ message }),
		)
		const id = randomUUID()
		yield* database.execute((db) =>
			Effect.gen(function* () {
				const sourceId = yield* createIntegrationSource(
					db,
					ORG,
					{ platform: "cloudflare", name: Arr.headNonEmpty(accounts).name },
					T0 - 60 * MIN,
				)
				yield* db.run(
					PG.insertInto(OAuthConnections).values({
						id,
						orgId: ORG,
						sourceId,
						provider: "cloudflare",
						externalUserId: Arr.headNonEmpty(accounts).id,
						externalAccountName: Arr.headNonEmpty(accounts).name,
						grantedAccountsJson:
							accounts.length > 1
								? JSON.stringify(
										Arr.map(accounts, (account) => ({
											id: account.id,
											name: account.name,
										})),
									)
								: null,
						connectedByUserId: Schema.decodeSync(UserId)("user_1"),
						scope,
						accessTokenCiphertext: accessEnc.ciphertext,
						accessTokenIv: accessEnc.iv,
						accessTokenTag: accessEnc.tag,
						expiresAt: null,
						createdAt: T0 - 60 * MIN,
						updatedAt: T0 - 60 * MIN,
					}),
				)
			}),
		)
	})

/**
 * Insert a BYO-ClickHouse settings row for ORG. `schemaVersion` defaults to the
 * running `clickHouseSchemaVersion` and `syncStatus` to "connected" — i.e. a
 * write-ready org whose gateway-written metrics land in its own CH. Override
 * either to simulate schema drift / a disconnected cluster.
 */
const seedByoClickHouse = (overrides: { syncStatus?: string; schemaVersion?: string | null } = {}) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(OrgClickHouseSettings).values({
					orgId: ORG,
					chUrl: "https://ch.example.com",
					chUser: "default",
					chDatabase: "maple",
					syncStatus: overrides.syncStatus ?? "connected",
					schemaVersion:
						overrides.schemaVersion === undefined
							? clickHouseSchemaVersion
							: overrides.schemaVersion,
					createdAt: T0 - 60 * MIN,
					updatedAt: T0 - 60 * MIN,
					createdBy: "user_1",
					updatedBy: "user_1",
				}),
			),
		)
	})

const seedStateRow = (values: Partial<CloudflareAnalyticsStateInsert> & { dataset: string }) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.insertInto(CloudflareAnalyticsState).values({
					id: randomUUID(),
					orgId: ORG,
					accountId: ACCOUNT_ID,
					zoneId: "",
					createdAt: T0 - 60 * MIN,
					updatedAt: T0 - 60 * MIN,
					...values,
				}),
			),
		)
	})

const loadStateRows = Effect.gen(function* () {
	const database = yield* Database
	return yield* database.execute((db) => db.run(PG.from(CloudflareAnalyticsState).select()))
})

/** Pin the org's adaptive call cap on its existing workers anchor rows. */
const seedGrantCap = (cap: number) =>
	Effect.gen(function* () {
		const database = yield* Database
		yield* database.execute((db) =>
			db.run(
				PG.update(CloudflareAnalyticsState)
					.set({ grantCallCap: cap })
					.where(($) => [$.dataset.eq("workers_invocations"), $.zoneId.eq("")]),
			),
		)
	})

const grantCapsOf = loadStateRows.pipe(
	Effect.map((rows) =>
		Arr.map(
			Arr.filter(rows, (row) => row.dataset === "workers_invocations" && row.zoneId === ""),
			(row) => row.grantCallCap,
		),
	),
)

interface FlatMetric {
	readonly name: string
	readonly value: number
	readonly serviceName: string
	readonly kind: "sum" | "gauge"
}

/** Flatten captured OTLP payloads into per-datapoint facts for assertions. */
const flattenOtlp = (calls: ReadonlyArray<OtlpCall>): FlatMetric[] => {
	const out: FlatMetric[] = []
	for (const call of calls) {
		for (const rm of call.payload.resourceMetrics) {
			const serviceName = Option.getOrElse(
				Option.flatMapNullishOr(
					Arr.findFirst(rm.resource.attributes, (a) => a.key === "service.name"),
					(a) => a.value.stringValue,
				),
				() => "",
			)
			for (const sm of rm.scopeMetrics) {
				for (const metric of sm.metrics) {
					const kind = metric.sum ? "sum" : "gauge"
					const dataPoints = metric.sum?.dataPoints ?? metric.gauge?.dataPoints ?? []
					for (const dp of dataPoints) {
						out.push({ name: metric.name, value: dp.asDouble, serviceName, kind })
					}
				}
			}
		}
	}
	return out
}

it("hasAnalyticsScopes", () => {
	// requires every analytics scope
	assert.isTrue(hasAnalyticsScopes(ANALYTICS_SCOPE))
	assert.isFalse(hasAnalyticsScopes("account-settings.read workers-scripts.read"))
	assert.isFalse(hasAnalyticsScopes(""))

	// is not satisfied by zone.read alone — zone analytics needs analytics.read
	// Regression: zone.read lists zones but does NOT authorize httpRequestsAdaptiveGroups, so a
	// token with account+zone read but no analytics.read polled workers fine while every zone
	// query was rejected "not authorized". Such a token must read as not analytics-capable.
	assert.isFalse(hasAnalyticsScopes("account-analytics.read zone.read"))
	assert.isTrue(hasAnalyticsScopes("account-analytics.read analytics.read zone.read"))
})

describe("CloudflareAnalyticsService", () => {
	it.effect("pollOrg skips a scope-incapable account without calling the API or touching state", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection("account-settings.read workers-scripts.read")
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG)
			assert.strictEqual(summary.skipped, "missing analytics scopes")
			assert.strictEqual(summary.callsMade, 0)
			// The account is skipped before any state rows exist — capability is surfaced
			// per account by the status endpoint (analyticsCapable), not by error stamps
			// rewritten every tick.
			const rows = yield* loadStateRows
			assert.strictEqual(rows.length, 0)
			assert.strictEqual(captured.length, 0)
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	it.effect("pollOrg discovers zones, emits metrics to the gateway, and advances watermarks", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const otlpCalls: OtlpCall[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG)
			assert.isNull(summary.skipped)
			assert.isAbove(summary.callsMade, 0)
			assert.isAbove(summary.rowsIngested, 0)

			const rows = yield* loadStateRows
			const httpRow = Option.getOrThrow(Arr.findFirst(rows, (row) => row.dataset === "http_requests"))
			const workersRow = Option.getOrThrow(
				Arr.findFirst(rows, (row) => row.dataset === "workers_invocations"),
			)
			assert.strictEqual(httpRow.zoneId, ZONE_ID)
			assert.strictEqual(httpRow.zoneName, ZONE_NAME)
			assert.isTrue(httpRow.enabled)
			assert.isNull(httpRow.lastError)
			// Head caught up to the safety-lag horizon: watermark = floor(now - 10min, 5min) = 11:50.
			const horizon = Date.parse("2026-07-02T11:50:00Z")
			assert.strictEqual(httpRow.watermarkAt, horizon)
			assert.strictEqual(workersRow.watermarkAt, horizon)
			// The backfill frontier filled in behind the head and, under the plan's 2h retention,
			// reached its floor (floor(now-2h)+1bucket = 10:05) within the same tick.
			const retentionFloor = Date.parse("2026-07-02T10:05:00Z")
			assert.strictEqual(httpRow.backfillAt, retentionFloor)
			assert.strictEqual(workersRow.backfillAt, retentionFloor)
			// Settings were interrogated and cached.
			assert.include(httpRow.settingsJson ?? "", "notOlderThan")
			// Lease released after the tick.
			assert.isNull(workersRow.leaseUntil)

			const metrics = flattenOtlp(otlpCalls)
			const requests = Option.getOrThrow(
				Arr.findFirst(metrics, (m) => m.name === "cloudflare.http.requests"),
			)
			assert.strictEqual(requests.value, 100) // count 10 × sampleInterval 10
			assert.strictEqual(requests.serviceName, `cloudflare/${ZONE_NAME}`)
			const workerRequests = Option.getOrThrow(
				Arr.findFirst(metrics, (m) => m.name === "cloudflare.worker.requests"),
			)
			assert.strictEqual(workerRequests.value, 42)

			assert.isTrue(
				Arr.some(metrics, (m) => m.name === "cloudflare.http.edge.ttfb" && m.kind === "gauge"),
			)
			assert.isTrue(
				Arr.some(metrics, (m) => m.name === "cloudflare.worker.cpu_time" && m.kind === "gauge"),
			)
			// Every gateway POST is authenticated with the org's public ingest key (which routes
			// the org to its own warehouse — managed Tinybird or BYO ClickHouse).
			assert.isAbove(otlpCalls.length, 0)
			assert.isTrue(
				Arr.every(otlpCalls, (call) => Str.startsWith("Bearer maple_pk_")(call.authorization)),
			)
			// Every resource names the grant's pull source.
			const source = yield* Effect.promise(() =>
				queryFirstRow<{ id: string }>(testDb, "SELECT id FROM sources WHERE platform = 'cloudflare'"),
			)
			const expectedSource = publicSourceId(Schema.decodeSync(SourceId)(source!.id))
			const stamped = Arr.flatMap(otlpCalls, (call) =>
				Arr.map(call.payload.resourceMetrics, (rm) =>
					Option.getOrUndefined(
						Option.flatMapNullishOr(
							Arr.findFirst(rm.resource.attributes, (a) => a.key === "maple_source_id"),
							(a) => a.value.stringValue,
						),
					),
				),
			)
			assert.deepStrictEqual(
				stamped,
				Arr.map(stamped, () => expectedSource),
			)
			// Nothing bypassed the gateway via a direct warehouse ingest.
			assert.strictEqual(captured.length, 0)
		}).pipe(Effect.provide(makeLayer(testDb, captured, { otlpCalls })))
	})

	const hyperdriveMysqlFixture: HyperdriveConfigFixture = {
		id: Str.repeat(32)("a"),
		name: "maple-mysql",
		origin: {
			database: "maple",
			host: "aws.connect.psdb.cloud",
			port: 3306,
			scheme: "mysql",
			user: "reader",
		},
	}
	// VPC-service origin variant: no host/port on the wire.
	const hyperdriveVpcFixture: HyperdriveConfigFixture = {
		id: Str.repeat(32)("b"),
		name: "maple-pg",
		origin: {
			database: "pgdb",
			scheme: "postgres",
			service_id: "svc-1",
			user: "writer",
		},
	}

	it.effect(
		"pollOrg discovers hyperdrive configs, reconciles renames, and soft-deletes vanished configs",
		() => {
			const testDb = freshDb()
			const captured: CapturedIngest[] = []
			const fetchOptions: FetchOptions = {
				hyperdriveConfigs: [hyperdriveMysqlFixture, hyperdriveVpcFixture],
			}
			return Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				yield* seedConnection()
				const service = yield* CloudflareAnalyticsService

				yield* service.pollOrg(ORG)
				const first = yield* service.listHyperdriveConfigs(ORG)
				assert.strictEqual(first.length, 2)
				const mysqlRow = Option.getOrThrow(
					Arr.findFirst(first, (row) => row.configId === hyperdriveMysqlFixture.id),
				)
				assert.strictEqual(mysqlRow.name, "maple-mysql")
				assert.strictEqual(mysqlRow.originHost, "aws.connect.psdb.cloud")
				assert.strictEqual(mysqlRow.originPort, 3306)
				assert.strictEqual(mysqlRow.originDatabase, "maple")
				// The VPC variant normalizes its absent host/port to null.
				const vpcRow = Option.getOrThrow(
					Arr.findFirst(first, (row) => row.configId === hyperdriveVpcFixture.id),
				)
				assert.isNull(vpcRow.originHost)
				assert.isNull(vpcRow.originPort)
				assert.strictEqual(vpcRow.originScheme, "postgres")

				// Rename one config and drop the other; the next discovery pass (TTL-gated)
				// updates in place and soft-deletes the vanished row.
				fetchOptions.hyperdriveConfigs = [{ ...hyperdriveMysqlFixture, name: "maple-mysql-renamed" }]
				yield* TestClock.setTime(T0 + 61 * MIN)
				yield* service.pollOrg(ORG)
				const second = yield* service.listHyperdriveConfigs(ORG)
				assert.strictEqual(second.length, 1)
				assert.strictEqual(nth(second, 0).name, "maple-mysql-renamed")

				const database = yield* Database
				const allRows = yield* database.execute((db) =>
					db.run(PG.from(CloudflareHyperdriveConfigs).select()),
				)
				const deleted = Option.getOrThrow(
					Arr.findFirst(allRows, (row) => row.configId === hyperdriveVpcFixture.id),
				)
				assert.isNotNull(deleted.deletedAt)

				// A re-appearing config resurrects its soft-deleted row (identity kept).
				fetchOptions.hyperdriveConfigs = [hyperdriveMysqlFixture, hyperdriveVpcFixture]
				yield* TestClock.setTime(T0 + 122 * MIN)
				yield* service.pollOrg(ORG)
				const third = yield* service.listHyperdriveConfigs(ORG)
				assert.strictEqual(third.length, 2)
				assert.strictEqual(
					Option.getOrThrow(Arr.findFirst(third, (row) => row.configId === hyperdriveVpcFixture.id))
						?.id,
					deleted.id,
				)
			}).pipe(Effect.provide(makeLayer(testDb, captured, fetchOptions)))
		},
	)

	// Seed a workers anchor (discovery + settings pre-stamped fresh so the whole call budget goes to
	// polling) plus `zoneCount` http zone rows with null settingsJson ⇒ no retention cap ⇒ the full
	// 24h backfill. >10 zones means the 24h history can't fit in one 50-call tick.
	const seedManyZones = (zoneCount: number) =>
		Effect.gen(function* () {
			yield* seedStateRow({
				dataset: "workers_invocations",
				zoneId: "",
				discoveredAt: T0 - 5 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			for (let i = 0; i < zoneCount; i++) {
				yield* seedStateRow({
					dataset: "http_requests",
					zoneId: `zone-${i}`,
					zoneName: `zone-${i}.example.com`,
					settingsFetchedAt: T0 - 5 * MIN,
				})
			}
		})

	// floor(now - 10min - 24h) — the 24h backfill floor when the plan imposes no retention cap.
	const BACKFILL_FLOOR = Date.parse("2026-07-01T11:50:00Z")
	const HORIZON = Date.parse("2026-07-02T11:50:00Z")

	// One account's state as of a steady tick: discovery and settings fresh, every row's head
	// `behindMs` short of the horizon with history already complete, so the tick is all head work.
	const seedBehindAccount = (accountId: string, zoneCount: number, behindMs: number) =>
		Effect.gen(function* () {
			const database = yield* Database
			const stamps = {
				orgId: ORG,
				accountId,
				settingsFetchedAt: T0 - 5 * MIN,
				watermarkAt: HORIZON - behindMs,
				backfillAt: BACKFILL_FLOOR,
				createdAt: T0 - 60 * MIN,
				updatedAt: T0 - 60 * MIN,
			}
			yield* database.execute((db) =>
				db.run(
					PG.insertInto(CloudflareAnalyticsState).values([
						{
							...stamps,
							id: randomUUID(),
							dataset: "workers_invocations",
							zoneId: "",
							discoveredAt: T0 - 5 * MIN,
						},
						...Array.from({ length: zoneCount }, (_, i) => ({
							...stamps,
							id: randomUUID(),
							dataset: "http_requests",
							zoneId: `${accountId}-zone-${i}`,
							zoneName: `${accountId}-zone-${i}.example.com`,
						})),
					]),
				),
			)
		})

	const watermarksOf = (accountId: string) =>
		loadStateRows.pipe(
			Effect.map((rows) => Arr.filter(rows, (row) => row.accountId === accountId)),
			Effect.map((rows) => ({
				http: Arr.map(
					Arr.filter(rows, (row) => row.dataset === "http_requests"),
					(row) => row.watermarkAt,
				),
				workers: Option.getOrUndefined(
					Option.map(
						Arr.findFirst(rows, (row) => row.dataset === "workers_invocations"),
						(row) => row.watermarkAt,
					),
				),
			})),
		)

	it.effect("a busy account cannot starve the grant's other account of calls", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const SMALL = "acct-small"
		const { tracer, named } = recordSpans()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			// The busy account comes first in status order AND is further behind: 40 zones six
			// hours back is ~30 head documents, more than the whole tick.
			yield* seedConnection(ANALYTICS_SCOPE, [
				{ id: ACCOUNT_ID, name: "Busy Account" },
				{ id: SMALL, name: "Small Account" },
			])
			yield* seedBehindAccount(ACCOUNT_ID, 40, 6 * 60 * MIN)
			yield* seedBehindAccount(SMALL, 1, 3 * 60 * MIN)
			yield* seedGrantCap(20)

			const service = yield* CloudflareAnalyticsService
			const first = yield* service.pollOrg(ORG).pipe(Effect.withTracer(tracer))
			// The grant's total is unchanged; it is only split differently.
			assert.strictEqual(first.callsMade, 20)
			// Advancing the head never rewinds history that is already filled in.
			const backfills = Arr.map(yield* loadStateRows, (row) => row.backfillAt)
			assert.deepStrictEqual(Arr.dedupe(backfills), [BACKFILL_FLOOR])
			const polls = named("CloudflareAnalyticsService.pollConnection")
			const smallPoll = Option.getOrThrow(
				Arr.findFirst(polls, (span) => span.attributes.get("maple.cloudflare.account_id") === SMALL),
			)
			assert.isAbove(Number(smallPoll.attributes.get("maple.cloudflare.calls")), 0)

			// Both of the small account's datasets moved in the very first tick...
			const afterOne = yield* watermarksOf(SMALL)
			assert.isAbove(afterOne.workers!, HORIZON - 3 * 60 * MIN)
			assert.isAbove(afterOne.http[0]!, HORIZON - 3 * 60 * MIN)
			// ...and the busy account still got the rest of the budget.
			const busy = yield* watermarksOf(ACCOUNT_ID)
			assert.isAbove(busy.workers!, HORIZON - 6 * 60 * MIN)
			assert.isTrue(Arr.every(busy.http, (watermark) => watermark! > HORIZON - 6 * 60 * MIN))

			// One window per head document per tick: three ticks bring it to the horizon.
			yield* service.pollOrg(ORG)
			yield* service.pollOrg(ORG)
			const caughtUp = yield* watermarksOf(SMALL)
			assert.strictEqual(caughtUp.workers, HORIZON)
			assert.deepStrictEqual(caughtUp.http, [HORIZON])
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	for (const unavailable of [
		{ enabled: false, maxDuration: 3600 },
		{ enabled: true, maxDuration: 0 },
	]) {
		it.effect(
			`cached unavailable ${JSON.stringify(unavailable)} survives discovery and clears stale connection error`,
			() => {
				const testDb = freshDb()
				const queries: string[] = []
				const enabledDuringRequests: boolean[] = []
				return Effect.gen(function* () {
					yield* TestClock.setTime(T0)
					yield* seedConnection()
					yield* seedStateRow({
						dataset: "firewall_events",
						enabled: unavailable.enabled,
						zoneId: ZONE_ID,
						zoneName: ZONE_NAME,
						settingsJson: JSON.stringify(unavailable),
						settingsFetchedAt: T0 - 5 * MIN,
						lastError: "Cloudflare OAuth request timed out",
						lastErrorAt: T0 - MIN,
					})
					const summary = yield* CloudflareAnalyticsService.use((service) => service.pollOrg(ORG))
					const row = Option.getOrThrow(
						Arr.findFirst(yield* loadStateRows, (row) => row.dataset === "firewall_events"),
					)
					assert.isFalse(row.enabled)
					assert.isAbove(enabledDuringRequests.length, 0)
					assert.isFalse(Arr.some(enabledDuringRequests, Boolean))
					assert.isNull(row.lastError)
					assert.isNull(row.lastErrorAt)
					assert.isNull(row.lastSuccessAt)
					assert.strictEqual(summary.failures.length, 0)
					assert.isFalse(
						Arr.some(
							queries,
							(query) =>
								Str.includes("MapleCfZoneAnalytics")(query) &&
								Str.includes("firewallEventsAdaptiveGroups")(query),
						),
					)
				}).pipe(
					Effect.provide(
						makeLayer(testDb, [], {
							graphqlQueries: queries,
							onGraphql: async () => {
								const row = await queryFirstRow<{ enabled: boolean }>(
									testDb,
									"SELECT enabled FROM cloudflare_analytics_state WHERE dataset = 'firewall_events'",
								)
								enabledDuringRequests.push(row!.enabled)
							},
						}),
					),
				)
			},
		)
	}

	for (const next of [null, { enabled: false, maxDuration: 0 }, { enabled: true, maxDuration: 3600 }]) {
		it.effect(`unavailable settings refresh preserves a paused zone ${JSON.stringify(next)}`, () => {
			const testDb = freshDb()
			const queries: string[] = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				yield* seedConnection()
				yield* seedStateRow({
					dataset: "workers_invocations",
					discoveredAt: T0,
					settingsFetchedAt: T0,
				})
				yield* seedStateRow({
					dataset: "firewall_events",
					zoneId: ZONE_ID,
					zoneName: ZONE_NAME,
					enabled: false,
					settingsJson: JSON.stringify({ enabled: false, maxDuration: 0 }),
					settingsFetchedAt: T0 - 25 * 60 * MIN,
				})
				const database = yield* Database
				yield* database.execute((db) =>
					db.run(
						PG.insertInto(CloudflareZoneSettings).values({
							orgId: ORG,
							accountId: ACCOUNT_ID,
							watchNewZones: false,
							zoneOverrides: {},
							createdAt: T0,
							updatedAt: T0,
						}),
					),
				)
				yield* CloudflareAnalyticsService.use((service) => service.pollOrg(ORG))
				const row = Option.getOrThrow(
					Arr.findFirst(yield* loadStateRows, (row) => row.dataset === "firewall_events"),
				)
				assert.isFalse(row.enabled)
				assert.isFalse(Arr.some(queries, Str.includes("MapleCfZoneAnalytics")))
			}).pipe(
				Effect.provide(
					makeLayer(testDb, [], {
						graphqlQueries: queries,
						settingsData: {
							viewer: {
								...settingsData.viewer,
								zones: [
									{ zoneTag: ZONE_ID, settings: { firewallEventsAdaptiveGroups: next } },
								],
							},
						},
					}),
				),
			)
		})
	}

	it.effect(
		"a denied account dataset keeps its denial on an indeterminate answer and recovers on a definitive one",
		() => {
			const testDb = freshDb()
			const denied = JSON.stringify({
				enabled: false,
				notOlderThan: 0,
				maxDuration: 0,
				availableFields: [],
			})
			const answer = (enabled: boolean | null) => ({
				viewer: {
					...settingsData.viewer,
					accounts: [
						{
							settings: {
								workersInvocationsAdaptive: {
									enabled,
									notOlderThan: 7200,
									maxDuration: 3600,
									availableFields: [],
								},
							},
						},
					],
				},
			})
			// One layer for the whole test; each tick swaps the settings answer it returns.
			const options = { settingsData: answer(null) }
			const workers = Effect.map(loadStateRows, (rows) =>
				Option.getOrThrow(Arr.findFirst(rows, (row) => row.dataset === "workers_invocations")),
			)
			return Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				yield* seedConnection()
				yield* seedStateRow({
					dataset: "workers_invocations",
					discoveredAt: T0,
					enabled: false,
					settingsJson: denied,
					settingsFetchedAt: T0 - 25 * 60 * MIN,
				})

				yield* CloudflareAnalyticsService.use((service) => service.pollOrg(ORG))
				const held = yield* workers
				assert.isFalse(held.enabled)
				assert.strictEqual(held.settingsJson, denied)
				assert.strictEqual(held.settingsFetchedAt, T0)

				// Still eligible for the next daily refresh, which now answers definitively.
				options.settingsData = answer(true)
				yield* TestClock.adjust(25 * 60 * MIN)
				yield* CloudflareAnalyticsService.use((service) => service.pollOrg(ORG))
				const back = yield* workers
				assert.isTrue(back.enabled)
				assert.include(back.settingsJson!, '"enabled":true')
			}).pipe(Effect.provide(makeLayer(testDb, [], options)))
		},
	)

	it.effect("disappeared unavailable zones invalidate settings and remain unpolled", () => {
		const testDb = freshDb()
		const queries: string[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({
				dataset: "firewall_events",
				zoneId: ZONE_ID,
				zoneName: ZONE_NAME,
				enabled: false,
				settingsJson: JSON.stringify({ enabled: false, maxDuration: 0 }),
				settingsFetchedAt: T0,
			})
			yield* CloudflareAnalyticsService.use((service) => service.pollOrg(ORG))
			const row = Option.getOrThrow(
				Arr.findFirst(yield* loadStateRows, (row) => row.dataset === "firewall_events"),
			)
			assert.isFalse(row.enabled)
			assert.isNull(row.settingsJson)
			assert.isNull(row.settingsFetchedAt)
			assert.isFalse(Arr.some(queries, Str.includes("MapleCfZoneAnalytics")))
		}).pipe(Effect.provide(makeLayer(testDb, [], { zones: [], graphqlQueries: queries })))
	})

	describe("feature switches", () => {
		const ADMIN = Schema.decodeSync(UserId)("user_admin")

		it.effect("with every feature off the org is skipped without a call to Cloudflare", () => {
			const testDb = freshDb()
			const captured: CapturedIngest[] = []
			const requestUrls: string[] = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				yield* seedConnection()
				const service = yield* CloudflareAnalyticsService
				yield* service.setFeatures(
					ORG,
					ADMIN,
					new CloudflareFeatureSettingsRequest({
						httpTrafficEnabled: false,
						firewallEnabled: false,
						dnsEnabled: false,
						workersEnabled: false,
						queuesEnabled: false,
						durableObjectsEnabled: false,
					}),
				)
				const summary = yield* service.pollOrg(ORG)
				assert.strictEqual(summary.skipped, "every feature off")
				assert.strictEqual(requestUrls.length, 0)
			}).pipe(Effect.provide(makeLayer(testDb, captured, { requestUrls })))
		})

		it.effect("refuses to store switches for an org with no Cloudflare connection", () => {
			const testDb = freshDb()
			return Effect.gen(function* () {
				const service = yield* CloudflareAnalyticsService
				const result = yield* Effect.flip(
					service.setFeatures(
						ORG,
						ADMIN,
						new CloudflareFeatureSettingsRequest({ dnsEnabled: false }),
					),
				)
				assert.strictEqual(result._tag, "@maple/http/errors/IntegrationsNotConnectedError")
			}).pipe(Effect.provide(makeLayer(testDb, [])))
		})
	})

	describe("zone selection", () => {
		const ADMIN = Schema.decodeSync(UserId)("user_admin")

		it.effect("resuming a zone forces rediscovery before it is polled again", () => {
			const testDb = freshDb()
			const captured: CapturedIngest[] = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				yield* seedStateRow({ dataset: "workers_invocations", discoveredAt: T0 - 5 * MIN })
				yield* seedStateRow({ dataset: "http_requests", zoneId: ZONE_ID, zoneName: ZONE_NAME })
				const service = yield* CloudflareAnalyticsService
				const anchorDiscoveredAt = loadStateRows.pipe(
					Effect.map((rows) =>
						Option.getOrUndefined(
							Option.map(
								Arr.findFirst(rows, (row) => row.dataset === "workers_invocations"),
								(row) => row.discoveredAt,
							),
						),
					),
				)
				yield* service.setZoneSettings(ORG, ADMIN, {
					accountId: ACCOUNT_ID,
					watchNewZones: true,
					zones: [{ zoneId: ZONE_ID, watched: false }],
				})
				assert.strictEqual(yield* anchorDiscoveredAt, T0 - 5 * MIN)
				yield* service.setZoneSettings(ORG, ADMIN, {
					accountId: ACCOUNT_ID,
					watchNewZones: true,
					zones: [{ zoneId: ZONE_ID, watched: true }],
				})
				assert.isNull(yield* anchorDiscoveredAt)
			}).pipe(Effect.provide(makeLayer(testDb, captured)))
		})
	})

	it.effect("a tick that lost its lease does not clear the successor's on release", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		// Simulate the overlap: while this tick is mid-poll (first GraphQL call),
		// a successor claims the anchor lease — as happens when a tick outlives
		// LEASE_MS. The finishing tick's release must be a compare-and-set on the
		// lease value it wrote, so the successor's live lease survives.
		const SUCCESSOR_LEASE = DateTime.toDateUtc(DateTime.makeUnsafe(T0 + 3 * MIN))
		let injected = false
		const onGraphql = async () => {
			if (injected) return
			injected = true
			await executeSql(
				testDb,
				`UPDATE cloudflare_analytics_state SET lease_until = $1
				 WHERE dataset = 'workers_invocations' AND zone_id = ''`,
				[SUCCESSOR_LEASE],
			)
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({
				dataset: "workers_invocations",
				zoneId: "",
				discoveredAt: T0 - 5 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			const service = yield* CloudflareAnalyticsService
			yield* service.pollOrg(ORG)

			const anchor = yield* Effect.promise(() =>
				queryFirstRow<{ lease_until: Date | string | null }>(
					testDb,
					`SELECT lease_until FROM cloudflare_analytics_state
					 WHERE dataset = 'workers_invocations' AND zone_id = ''`,
				),
			)
			// Pre-CAS this was nulled by the stale tick's unconditional release,
			// letting a third tick overlap the successor.
			assert.strictEqual(
				DateTime.toEpochMillis(DateTime.makeUnsafe(anchor!.lease_until ?? 0)),
				SUCCESSOR_LEASE.getTime(),
			)
		}).pipe(Effect.provide(makeLayer(testDb, captured, { onGraphql })))
	})

	it.effect("pollOrg skips an account whose lease another tick holds", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({ dataset: "workers_invocations", leaseUntil: T0 + 3 * MIN })
			const service = yield* CloudflareAnalyticsService
			const result = yield* service.pollOrg(ORG)
			assert.strictEqual(result.rowsIngested, 0)
			assert.strictEqual(result.skipped, "lease held by another tick")
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	it.effect("a refresh another isolate wins never disables the datasets of the renewed grant", () =>
		// The winner's tokens land before the losing poll records its failure, or only after it.
		Effect.forEach(["before", "after"] as const, (winnerLands) => {
			const testDb = freshDb()
			const captured: CapturedIngest[] = []
			const setGrant = (set: PG.UpdateSetOf<typeof OAuthConnections>) =>
				Database.use((database) =>
					database.execute((db) =>
						db.run(
							PG.update(OAuthConnections)
								.set(set)
								.where(($) => [$.orgId.eq(ORG)]),
						),
					),
				)
			const winnerStores = setGrant({ revokedAt: null, expiresAt: null, updatedAt: T0 + 1 })
			// Both isolates share the database, so the losing one's service writes to the same grant.
			const losingOAuth = Layer.effect(
				CloudflareOAuthService,
				Effect.gen(function* () {
					const oauth = yield* CloudflareOAuthService.make
					const database = yield* Database
					return {
						...oauth,
						getValidAccessToken: (orgId, accountId) =>
							oauth
								.getValidAccessToken(orgId, accountId)
								.pipe(
									Effect.tapError(() =>
										winnerLands === "before"
											? winnerStores.pipe(
													Effect.provideService(Database, database),
													Effect.orDie,
												)
											: Effect.void,
									),
								),
					} satisfies CloudflareOAuthService["Service"]
				}),
			)
			return Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				yield* seedConnection()
				// Expired with no refresh token to use: the poll's own refresh finds the grant dead.
				yield* setGrant({ expiresAt: T0 - MIN })
				const oauth = yield* CloudflareOAuthService
				const service = yield* CloudflareAnalyticsService
				yield* service.pollOrg(ORG)
				const revokedAfterPoll = nth((yield* oauth.getStatus(ORG)).accounts, 0).revoked
				assert.strictEqual(revokedAfterPoll, winnerLands === "after")
				const source = yield* Effect.promise(() =>
					queryFirstRow<{ disconnected_at: Date | null }>(
						testDb,
						"SELECT disconnected_at FROM sources WHERE platform = 'cloudflare'",
					),
				)
				assert.strictEqual(source?.disconnected_at !== null, winnerLands === "after")

				yield* winnerStores
				const rows = yield* loadStateRows
				assert.isAbove(rows.length, 0)
				assert.isTrue(Arr.every(rows, (row) => row.enabled))
				yield* TestClock.adjust("5 minutes")
				assert.isAbove((yield* service.pollOrg(ORG)).rowsIngested, 0)
			}).pipe(
				Effect.provide(
					Layer.effect(CloudflareAnalyticsService, CloudflareAnalyticsService.make).pipe(
						Layer.provide(FetchHttpClient.layer),
						Layer.provideMerge(losingOAuth.pipe(Layer.provide(FetchHttpClient.layer))),
						Layer.provideMerge(makeLayer(testDb, captured)),
					),
				),
			)
		}),
	)

	it.effect("pollOrg skips connections stamped revoked; resetOrgState clears the stamp", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(OAuthConnections)
						.set({ revokedAt: T0 - MIN })
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			const service = yield* CloudflareAnalyticsService
			const result = yield* service.pollOrg(ORG)
			assert.strictEqual(result.skipped, "revoked")
			assert.strictEqual(result.callsMade, 0)

			yield* service.resetOrgState(ORG)
			const rows = yield* database.execute((db) =>
				db.run(
					PG.from(OAuthConnections)
						.select()
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			assert.isNull(nth(rows, 0).revokedAt)
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	it.effect("findHttpZone returns the enabled zone's account and skips disabled or orphaned rows", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* seedStateRow({
				dataset: "http_requests",
				zoneId: "z-off",
				zoneName: "off.example.com",
				enabled: false,
			})
			yield* seedStateRow({
				dataset: "http_requests",
				zoneId: "z-orphan",
				zoneName: "orphan.example.com",
				accountId: "",
			})
			yield* seedStateRow({ dataset: "http_requests", zoneId: ZONE_ID, zoneName: ZONE_NAME })
			const service = yield* CloudflareAnalyticsService

			const found = yield* service.findHttpZone(ORG, ZONE_NAME)
			assert.deepStrictEqual(found, { zoneId: ZONE_ID, accountId: ACCOUNT_ID })
			assert.isNull(yield* service.findHttpZone(ORG, "off.example.com"))
			assert.isNull(yield* service.findHttpZone(ORG, "orphan.example.com"))
			assert.isNull(yield* service.findHttpZone(asOrgId("org_other"), ZONE_NAME))
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	it.effect("each tick reports onto the grant's source, and a reconnect clears a revoked grant", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const fetchOptions: Types.Mutable<FetchOptions> = {
			graphqlErrors: [{ message: "quota exceeded" }],
		}
		const readSource = Effect.promise(() =>
			queryFirstRow<{
				last_poll_ok_at: Date | null
				last_poll_error: string | null
				disconnected_at: Date | null
				poll_resources: { total: number; unhealthy: number } | null
			}>(
				testDb,
				"SELECT last_poll_ok_at, last_poll_error, disconnected_at, poll_resources FROM sources WHERE platform = 'cloudflare'",
			),
		)
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({
				dataset: "http_requests",
				zoneId: ZONE_ID,
				zoneName: ZONE_NAME,
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			yield* seedStateRow({
				dataset: "workers_invocations",
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			const service = yield* CloudflareAnalyticsService
			yield* service.pollOrg(ORG)
			const failed = yield* readSource
			assert.include(failed!.last_poll_error ?? "", "quota exceeded")
			assert.isNull(failed!.last_poll_ok_at)
			assert.isAbove(failed!.poll_resources?.total ?? 0, 1)
			assert.strictEqual(failed!.poll_resources?.unhealthy, failed!.poll_resources?.total)

			delete fetchOptions.graphqlErrors
			yield* TestClock.adjust("5 minutes")
			yield* service.pollOrg(ORG)
			const healthy = yield* readSource
			assert.isNull(healthy!.last_poll_error)
			assert.isNotNull(healthy!.last_poll_ok_at)
			assert.deepStrictEqual(healthy!.poll_resources, {
				total: failed!.poll_resources?.total ?? 0,
				unhealthy: 0,
			})

			const database = yield* Database
			yield* database.execute((db) =>
				db.run(
					PG.update(OAuthConnections)
						.set({ revokedAt: T0 })
						.where(($) => [$.orgId.eq(ORG)]),
				),
			)
			yield* service.pollOrg(ORG)
			const revoked = yield* readSource
			assert.isNotNull(revoked!.disconnected_at)
			assert.match(revoked!.last_poll_error ?? "", /Reconnect Cloudflare/)

			yield* service.resetOrgState(ORG)
			yield* TestClock.adjust("5 minutes")
			yield* service.pollOrg(ORG)
			const reconnected = yield* readSource
			assert.isNull(reconnected!.disconnected_at)
			assert.isNull(reconnected!.last_poll_error)
		}).pipe(Effect.provide(makeLayer(testDb, captured, fetchOptions)))
	})

	it.effect("a zone authz failure is the connection's health, not an exception event", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const { tracer, named } = recordSpans()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({
				dataset: "http_requests",
				zoneId: ZONE_ID,
				zoneName: ZONE_NAME,
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG).pipe(Effect.withTracer(tracer))
			// The token's missing permission repeats every tick until the tenant reconnects, so it
			// lands on the summary and the row, never as a failed span.
			const observed = named("CloudflareAnalyticsService.datasetPollFailed")
			assert.isAbove(observed.length, 0)
			assert.deepStrictEqual(Arr.filter(observed, spanFailed), [])
			// Regression for the invisible outage: a Cloudflare "not authorized" on the zone dataset
			// used to be written ONLY to cloudflare_analytics_state.lastError with zero telemetry, so a
			// fully-broken integration was invisible to find_errors/logs for hours. It must now be a
			// classified, first-class failure on the summary (which the seam logs as a warning and
			// the source's health shows).
			const authz = Option.getOrThrow(
				Arr.findFirst(
					summary.failures,
					(failure) => failure.kind === "authz" && failure.datasetId === "http_requests",
				),
			)
			assert.strictEqual(authz.scope, "zone")
			assert.include(authz.message, "not authorized")
			assert.strictEqual(summary.rowsIngested, 0)
			const rows = yield* loadStateRows
			const httpRow = Option.getOrThrow(Arr.findFirst(rows, (row) => row.dataset === "http_requests"))
			assert.include(httpRow.lastError ?? "", "not authorized")
		}).pipe(
			Effect.provide(
				makeLayer(testDb, captured, {
					graphqlErrors: [{ message: "not authorized to access these fields" }],
				}),
			),
		)
	})

	it.effect("one dataset's authz failure does not starve its batched siblings", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			for (const dataset of ["http_requests", "firewall_events"]) {
				yield* seedStateRow({
					dataset,
					zoneId: ZONE_ID,
					zoneName: ZONE_NAME,
					watermarkAt: T0 - 30 * MIN,
					settingsFetchedAt: T0 - 5 * MIN,
				})
			}
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG)
			// Cloudflare nulls the whole document's data when the token cannot read one selection.
			// Only the dataset it cannot read fails; the sibling is re-queried alone and advances.
			// It sits out the tick's later rounds instead of failing again on each backfill window.
			assert.deepStrictEqual(
				Arr.map(summary.failures, (failure) => `${failure.datasetId}:${failure.kind}`),
				["firewall_events:authz"],
			)
			assert.isAbove(summary.rowsIngested, 0)
			const rows = yield* loadStateRows
			const http = Option.getOrThrow(Arr.findFirst(rows, (r) => r.dataset === "http_requests"))
			assert.isAbove(http.watermarkAt ?? 0, T0 - 30 * MIN)
			assert.isNull(http.lastError)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, captured, {
					graphqlErrors: [
						{
							message: "not authorized for that account",
							path: ["viewer", "zones", 0, "firewall"],
						},
					],
				}),
			),
		)
	})

	it.effect("a Cloudflare rate limit is a quiet org-wide backoff, not a per-dataset failure", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const { tracer, named } = recordSpans()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			// Several datasets behind the head: without the collapse this tick produced one
			// CloudflareAnalyticsPollError per dataset × zone-chunk (~1.7k events/day in prod).
			for (const dataset of ["http_requests", "firewall_events", "dns_queries"]) {
				yield* seedStateRow({
					dataset,
					zoneId: ZONE_ID,
					zoneName: ZONE_NAME,
					watermarkAt: T0 - 30 * MIN,
					settingsFetchedAt: T0 - 5 * MIN,
				})
			}
			yield* seedStateRow({
				dataset: "workers_invocations",
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG).pipe(Effect.withTracer(tracer))
			// The poll span says why it stopped and that the windows are still owed.
			const poll = nth(named("CloudflareAnalyticsService.pollConnection"), 0)
			assert.strictEqual(poll.attributes.get("maple.cloudflare.stop_reason"), "rate_limited")
			assert.isAbove(Number(poll.attributes.get("maple.cloudflare.pending_items")), 0)
			assert.include(
				Arr.map(named("CloudflareAnalyticsService.pollDatasetChunk"), (span) =>
					span.attributes.get("maple.cloudflare.outcome"),
				),
				"rate-limited",
			)
			// Classified as `rate-limited` → no failure outcome at all, so nothing reaches the
			// observeDatasetFailure seam that records exception events.
			assert.strictEqual(summary.failures.length, 0)
			assert.strictEqual(summary.rowsIngested, 0)
			// One depleted budget stops the org's tick instead of burning the whole call budget:
			// at most the settings probe plus the single document that hit the limiter.
			assert.isAtMost(summary.callsMade, 2)

			const rows = yield* loadStateRows
			for (const row of rows) {
				// Our own pacing is not a tenant-facing integration error, and nothing is disabled.
				assert.isNull(row.lastError, `${row.dataset} must not record a tenant-facing error`)
				assert.isTrue(row.enabled, `${row.dataset} must stay enabled`)
				// Frontiers stay put — the same windows are retried after the backoff. (Rows that
				// discovery created this tick simply have no watermark yet.)
				if (row.watermarkAt != null) assert.strictEqual(row.watermarkAt, T0 - 30 * MIN)
			}
			// A rate limit writes no persisted backoff: the connection sits out a 5-minute lease hold.
			const anchor = Option.getOrThrow(
				Arr.findFirst(rows, (row) => row.dataset === "workers_invocations" && row.zoneId === ""),
			)
			assert.isNull(anchor.backoffReason)
			assert.isNull(anchor.backoffUntil)
			assert.strictEqual(anchor.leaseUntil, T0 + 5 * MIN)
			assert.strictEqual(captured.length, 0)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, captured, {
					graphqlErrors: [
						{ message: "Rate limiter budget depleted. Please try again after 5 minutes." },
					],
				}),
			),
		)
	})

	it.effect("a rate-limited tick halves the grant's call cap, never below the floor", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const { tracer, named } = recordSpans()
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({
				dataset: "workers_invocations",
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			const service = yield* CloudflareAnalyticsService

			// No stored cap yet: the tick runs at the starting cap and halves it.
			yield* service.pollOrg(ORG).pipe(Effect.withTracer(tracer))
			const org = nth(named("CloudflareAnalyticsService.pollOrg"), 0)
			assert.strictEqual(org.attributes.get("maple.cloudflare.grant_cap"), 60)
			assert.strictEqual(org.attributes.get("maple.cloudflare.grant_cap_next"), 30)
			assert.deepStrictEqual(yield* grantCapsOf, [30])

			// Near the floor a halving clamps to it, and a further rate limit keeps it there. Each
			// poll comes after the previous one's 5-minute lease hold.
			yield* seedGrantCap(8)
			yield* TestClock.setTime(T0 + 11 * MIN)
			yield* service.pollOrg(ORG)
			assert.deepStrictEqual(yield* grantCapsOf, [5])
			yield* TestClock.setTime(T0 + 32 * MIN)
			yield* service.pollOrg(ORG)
			assert.deepStrictEqual(yield* grantCapsOf, [5])
		}).pipe(
			Effect.provide(
				makeLayer(testDb, captured, {
					graphqlErrors: [
						{ message: "Rate limiter budget depleted. Please try again after 5 minutes." },
					],
				}),
			),
		)
	})

	it.effect("a tick that spends the whole cap grows it, up to the ceiling", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			// 100 zones with a full 24h backfill owed: far more work than any cap allows.
			yield* seedManyZones(100)
			const service = yield* CloudflareAnalyticsService

			const first = yield* service.pollOrg(ORG)
			assert.strictEqual(first.callsMade, 60)
			assert.deepStrictEqual(yield* grantCapsOf, [65])

			// Growth stops at the ceiling.
			yield* seedGrantCap(148)
			const second = yield* service.pollOrg(ORG)
			assert.strictEqual(second.callsMade, 148)
			assert.deepStrictEqual(yield* grantCapsOf, [150])
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	it.effect("a tick with calls to spare holds the cap where it is", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedBehindAccount(ACCOUNT_ID, 1, 30 * MIN)
			yield* seedGrantCap(40)
			const service = yield* CloudflareAnalyticsService

			const summary = yield* service.pollOrg(ORG)
			assert.isAbove(summary.callsMade, 0)
			assert.isBelow(summary.callsMade, 40)
			assert.deepStrictEqual(yield* grantCapsOf, [40])
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	it.effect(
		"a plan-gated 'does not have access to the path' error disables the dataset without telemetry",
		() => {
			const testDb = freshDb()
			const captured: CapturedIngest[] = []
			return Effect.gen(function* () {
				yield* TestClock.setTime(T0)
				yield* seedConnection()
				for (const dataset of ["http_requests", "firewall_events"]) {
					yield* seedStateRow({
						dataset,
						zoneId: ZONE_ID,
						zoneName: ZONE_NAME,
						watermarkAt: T0 - 30 * MIN,
						settingsFetchedAt: T0 - 5 * MIN,
					})
				}
				const service = yield* CloudflareAnalyticsService
				const summary = yield* service.pollOrg(ORG)
				// Cloudflare gates firewall_events behind the zone's plan ("does not have access to the
				// path ... access controls"). That is an expected per-plan degradation — the dataset must
				// be quietly disabled (like a "not enabled" error), NOT raised as an AnalyticsPollError.
				assert.strictEqual(summary.failures.length, 0)
				const rows = yield* loadStateRows
				const firewall = Option.getOrThrow(
					Arr.findFirst(rows, (r) => r.dataset === "firewall_events" && r.zoneId === ZONE_ID),
				)
				const http = Option.getOrThrow(
					Arr.findFirst(rows, (r) => r.dataset === "http_requests" && r.zoneId === ZONE_ID),
				)
				assert.isFalse(firewall.enabled, "plan-gated dataset must be disabled")
				// The clean sibling wasn't the problem — Cloudflare voids the whole batch's `data` when one
				// selection is gated. It must not be dragged into a "carried no data" failure.
				assert.isTrue(http.enabled, "clean sibling must stay enabled")
			}).pipe(
				Effect.provide(
					makeLayer(testDb, captured, {
						graphqlErrors: [
							{
								message:
									"zone 'z' does not have access to the path. Refer to this page for more details about access controls: https://developers.cloudflare.com/analytics/graphql-api/errors/",
								path: ["viewer", "zones", 0, "firewall"],
							},
						],
					}),
				),
			)
		},
	)

	it.effect("account datasets turned off by an auth failure come back once discovery works again", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({ dataset: "workers_invocations", enabled: false })
			const service = yield* CloudflareAnalyticsService
			yield* service.pollOrg(ORG)
			const rows = yield* loadStateRows
			const workers = Option.getOrThrow(
				Arr.findFirst(rows, (row) => row.dataset === "workers_invocations"),
			)
			assert.isTrue(workers.enabled)
		}).pipe(Effect.provide(makeLayer(testDb, captured)))
	})

	it.effect("pollOrg records a zones-list auth failure, disables rows, and holds watermarks", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const otlpCalls: OtlpCall[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			yield* seedStateRow({
				dataset: "http_requests",
				zoneId: ZONE_ID,
				zoneName: ZONE_NAME,
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG)
			// A 401 on the zones list means Cloudflare no longer honors the token: the tick
			// aborts before any GraphQL/ingest work and flags the org for reconnect.
			assert.strictEqual(
				summary.skipped,
				"zone discovery failed: @maple/http/errors/IntegrationsRevokedError",
			)
			assert.strictEqual(summary.callsMade, 0)
			assert.strictEqual(summary.rowsIngested, 0)

			const rows = yield* loadStateRows
			const httpRow = Option.getOrThrow(Arr.findFirst(rows, (row) => row.dataset === "http_requests"))
			// Revocation records the error on every state row and disables them until reconnect…
			assert.include(httpRow.lastError ?? "", "reconnect")
			assert.isFalse(httpRow.enabled)
			// …while the watermark holds, so a reconnect resumes from where polling stopped.
			assert.strictEqual(httpRow.watermarkAt, T0 - 30 * MIN)
			assert.strictEqual(otlpCalls.length, 0)
			assert.strictEqual(captured.length, 0)
		}).pipe(Effect.provide(makeLayer(testDb, captured, { otlpCalls, zonesStatus: 401 })))
	})

	it.effect("pollOrg emits OTLP sum/gauge metrics to the ingest gateway", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const otlpCalls: OtlpCall[] = []
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG)
			assert.isAbove(summary.rowsIngested, 0)
			assert.isAbove(otlpCalls.length, 0)

			// Attributed to the org via its public ingest key → the gateway routes it per-org
			// (managed Tinybird or the org's BYO ClickHouse), and meters it there.
			assert.isTrue(
				Arr.every(otlpCalls, (call) => Str.startsWith("Bearer maple_pk_")(call.authorization)),
			)

			// A well-formed OTLP envelope: request counts are a DELTA-temporality monotonic sum.
			const requestsMetric = Option.getOrThrow(
				Arr.findFirst(
					Arr.flatMap(otlpCalls, (call) =>
						Arr.flatMap(call.payload.resourceMetrics, (rm) =>
							Arr.flatMap(rm.scopeMetrics, (sm) => sm.metrics),
						),
					),
					(metric) => metric.name === "cloudflare.http.requests",
				),
			)
			assert.isDefined(requestsMetric.sum)
			assert.strictEqual(requestsMetric.sum.aggregationTemporality, 1)
			assert.strictEqual(requestsMetric.sum.isMonotonic, true)
		}).pipe(Effect.provide(makeLayer(testDb, captured, { otlpCalls })))
	})

	// Production: an edge-blocked ingest key got a 403 HTML block page, and every dataset of every
	// tick raised a poll error carrying the page. A refused key is health plus a backoff instead.
	it.effect("a 403 HTML block page from ingest is a refusal: short message, no failure, backed off", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const otlpCalls: OtlpCall[] = []
		const metricsHtml =
			'<!DOCTYPE html>\n<!--[if lt IE 7]> <html class="no-js ie6 oldie" lang="en-US"> <![endif]-->\n' +
			"<head><title>Attention Required! | Cloudflare</title></head><body>blocked</body></html>"
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			for (const dataset of ["http_requests", "firewall_events"]) {
				yield* seedStateRow({
					dataset,
					zoneId: ZONE_ID,
					zoneName: ZONE_NAME,
					watermarkAt: T0 - 30 * MIN,
					settingsFetchedAt: T0 - 5 * MIN,
				})
			}
			yield* seedStateRow({
				dataset: "workers_invocations",
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
			})
			const service = yield* CloudflareAnalyticsService
			const first = yield* service.pollOrg(ORG)
			assert.strictEqual(first.failures.length, 0)
			assert.strictEqual(otlpCalls.length, 1)
			const rows = yield* loadStateRows
			const httpRow = Option.getOrThrow(Arr.findFirst(rows, (row) => row.dataset === "http_requests"))
			assert.strictEqual(
				httpRow.lastError,
				'Cloudflare metrics ingest returned 403: HTML response "Attention Required! | Cloudflare" (cf-ray 8d1f2e3a4b5c6d7e-FRA)',
			)
			assert.strictEqual(httpRow.watermarkAt, T0 - 30 * MIN)
			// The backoff makes the next tick skip the org instead of re-posting.
			yield* TestClock.adjust(MIN)
			yield* service.pollOrg(ORG)
			assert.strictEqual(otlpCalls.length, 1)
			yield* TestClock.adjust(10 * MIN)
			yield* service.pollOrg(ORG)
			assert.strictEqual(otlpCalls.length, 2)
		}).pipe(Effect.provide(makeLayer(testDb, captured, { otlpCalls, metricsStatus: 403, metricsHtml })))
	})

	// Every account of an org posts with the same org key, so one refusal holds the siblings too.
	it.effect("an ingest refusal on one account holds the org's other accounts without posting", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const otlpCalls: OtlpCall[] = []
		const SECOND_ACCOUNT = "acct-2"
		const secondZone = {
			...zoneFixture,
			id: "zone-2",
			name: "beta.example",
			account: { id: SECOND_ACCOUNT, name: "Second Account" },
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection(ANALYTICS_SCOPE, [
				{ id: ACCOUNT_ID, name: "Test Account" },
				{ id: SECOND_ACCOUNT, name: "Second Account" },
			])
			const service = yield* CloudflareAnalyticsService
			const summary = yield* service.pollOrg(ORG)
			assert.strictEqual(summary.failures.length, 0)
			assert.strictEqual(otlpCalls.length, 1)
			const rows = yield* loadStateRows
			const secondAnchor = Option.getOrThrow(
				Arr.findFirst(
					rows,
					(row) => row.accountId === SECOND_ACCOUNT && row.dataset === "workers_invocations",
				),
			)
			assert.include(secondAnchor.lastError ?? "", "ingest returned 403")
			assert.strictEqual(secondAnchor.backoffReason, "ingest_refused")
			assert.isAbove(secondAnchor.backoffUntil ?? 0, T0)
			// Neither account posts again inside the backoff.
			yield* TestClock.adjust(MIN)
			yield* service.pollOrg(ORG)
			assert.strictEqual(otlpCalls.length, 1)
		}).pipe(
			Effect.provide(
				makeLayer(testDb, captured, {
					otlpCalls,
					metricsStatus: 403,
					zonesByAccount: { [ACCOUNT_ID]: [zoneFixture], [SECOND_ACCOUNT]: [secondZone] },
				}),
			),
		)
	})

	describe("poll backoff", () => {
		const anchorRow = loadStateRows.pipe(
			Effect.map((rows) =>
				Option.getOrThrow(
					Arr.findFirst(rows, (row) => row.dataset === "workers_invocations" && row.zoneId === ""),
				),
			),
		)

		/** A caught-up-enough connection whose discovery is fresh, so a poll spends calls only on documents. */
		const seedBehindAnchor = (values: Omit<Partial<CloudflareAnalyticsStateInsert>, "dataset"> = {}) =>
			seedStateRow({
				dataset: "workers_invocations",
				watermarkAt: T0 - 30 * MIN,
				settingsFetchedAt: T0 - 5 * MIN,
				discoveredAt: T0 - 5 * MIN,
				...values,
			})

		const pollAt = (ms: number) =>
			Effect.gen(function* () {
				yield* TestClock.setTime(ms)
				const service = yield* CloudflareAnalyticsService
				return yield* service.pollOrg(ORG)
			})

		it.effect(
			"a refused ingest escalates 7, 15, 30, 60 minutes, holds the frontier, and clears on acceptance",
			() => {
				const testDb = freshDb()
				const captured: CapturedIngest[] = []
				const otlpCalls: OtlpCall[] = []
				const fetchOptions: FetchOptions = { otlpCalls, metricsStatus: 402 }
				return Effect.gen(function* () {
					yield* TestClock.setTime(T0)
					yield* seedConnection()
					yield* seedBehindAnchor()

					const ladder = Arr.make(
						{ at: T0, streak: 1, until: T0 + 7 * MIN },
						{ at: T0 + 8 * MIN, streak: 2, until: T0 + 23 * MIN },
						{ at: T0 + 24 * MIN, streak: 3, until: T0 + 54 * MIN },
						{ at: T0 + 55 * MIN, streak: 4, until: T0 + 115 * MIN },
						// The top step repeats once the ladder is climbed.
						{ at: T0 + 116 * MIN, streak: 4, until: T0 + 176 * MIN },
					)
					yield* Effect.forEach(
						ladder,
						(step) =>
							Effect.gen(function* () {
								const posted = otlpCalls.length
								yield* pollAt(step.at)
								assert.strictEqual(
									otlpCalls.length,
									posted + 1,
									"each poll posts once and is refused",
								)
								const anchor = yield* anchorRow
								assert.strictEqual(anchor.backoffReason, "ingest_refused")
								assert.strictEqual(anchor.backoffStreak, step.streak)
								assert.strictEqual(anchor.backoffUntil, step.until)
								// Nothing landed, so the frontier never moves while ingest refuses.
								assert.strictEqual(anchor.watermarkAt, T0 - 30 * MIN)
							}),
						{ discard: true },
					)

					fetchOptions.metricsStatus = 200
					const accepted = yield* pollAt(T0 + 177 * MIN)
					assert.isAbove(accepted.rowsIngested, 0)
					const anchor = yield* anchorRow
					assert.isNull(anchor.backoffUntil)
					assert.isNull(anchor.backoffReason)
					assert.strictEqual(anchor.backoffStreak, 0)
					assert.isAbove(anchor.watermarkAt ?? 0, T0 - 30 * MIN)
				}).pipe(Effect.provide(makeLayer(testDb, captured, fetchOptions)))
			},
		)

		it.effect("a poll that lost its lease publishes no backoff over its successor's", () => {
			const testDb = freshDb()
			const captured: CapturedIngest[] = []
			const gate = gateFirstGraphql()
			const fetchOptions: FetchOptions = { onGraphql: gate.onGraphql }
			return Effect.gen(function* () {
				yield* seedConnection()
				// An expired backoff: tick A may claim, and a successful successor clears it.
				yield* seedBehindAnchor({
					backoffUntil: T0 - MIN,
					backoffStreak: 1,
					backoffReason: "ingest_refused",
				})
				const tickA = yield* Effect.forkChild(pollAt(T0))
				yield* Effect.promise(() => gate.reached)

				// A's lease runs out while it waits; B claims, ingests and clears the backoff.
				const tickB = yield* pollAt(T0 + 5 * MIN)
				assert.isNull(tickB.skipped)
				assert.isNull((yield* anchorRow).backoffUntil)

				// A resumes and ingest refuses it: with no lease, it must write nothing.
				fetchOptions.metricsStatus = 402
				gate.release()
				yield* Fiber.join(tickA)
				const anchor = yield* anchorRow
				assert.isNull(anchor.backoffUntil)
				assert.isNull(anchor.backoffReason)
				assert.strictEqual(anchor.backoffStreak, 0)
				assert.isNull(anchor.leaseUntil)
			}).pipe(Effect.provide(makeLayer(testDb, captured, fetchOptions)))
		})
	})

	it.effect(
		"getIntegrationStatus merges the OAuth connection with analytics state for a connected org",
		() =>
			Effect.gen(function* () {
				{
					const testDb = freshDb()
					const captured: CapturedIngest[] = []
					yield* Effect.gen(function* () {
						yield* seedConnection()
						yield* seedStateRow({
							dataset: "http_requests",
							zoneId: ZONE_ID,
							zoneName: ZONE_NAME,
							lastSuccessAt: T0 - 5 * MIN,
							watermarkAt: T0 - 15 * MIN,
						})
						yield* seedStateRow({
							dataset: "workers_invocations",
							lastError: "boom",
							lastErrorAt: T0,
						})
						const service = yield* CloudflareAnalyticsService
						const status = yield* service.getIntegrationStatus(ORG)
						assert.isTrue(status.connected)
						assert.strictEqual(status.accountId, ACCOUNT_ID)
						assert.strictEqual(status.accountName, "Test Account")
						assert.strictEqual(status.connectedByUserId, "user_1")
						assert.strictEqual(status.scope, ANALYTICS_SCOPE)
						// Full analytics scope → the card unlocks the analytics UI.
						assert.isTrue(status.analyticsCapable)
						assert.strictEqual(status.zones.length, 1)
						assert.strictEqual(status.zones[0]?.id, ZONE_ID)
						assert.strictEqual(status.zones[0]?.name, ZONE_NAME)
						assert.strictEqual(status.zones[0]?.lastSyncedAt, T0 - 5 * MIN)
						assert.strictEqual(status.workers?.lastError, "boom")
					}).pipe(Effect.provide(makeLayer(testDb, captured)))
				}
				{
					// getIntegrationStatus reports analyticsCapable=false and null workers for a scope-limited token
					const testDb = freshDb()
					const captured: CapturedIngest[] = []
					yield* Effect.gen(function* () {
						// Connected, but the token lacks analytics.read — connected yet not analytics-capable,
						// and with no workers state row the workers block maps to null.
						yield* seedConnection("account-settings.read workers-scripts.read")
						const service = yield* CloudflareAnalyticsService
						const status = yield* service.getIntegrationStatus(ORG)
						assert.isTrue(status.connected)
						assert.isFalse(status.analyticsCapable)
						assert.deepStrictEqual(status.zones, [])
						assert.strictEqual(status.workers, null)
					}).pipe(Effect.provide(makeLayer(testDb, captured)))
				}
			}),
	)

	it.effect("getUsage folds warehouse rows into per-service usage", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const queryStub: CompiledQueryStub = {
			rows: [
				{
					serviceName: "cloudflare-worker/my-worker",
					bucket: "2026-07-02T10:00:00.000Z",
					requests: 42.4,
					datapoints: 12,
					lastTimeUnix: "2026-07-02T10:55:00.000Z",
				},
				{
					serviceName: "cloudflare/example.com",
					bucket: "2026-07-02T10:00:00.000Z",
					requests: 100.2,
					datapoints: 24,
					lastTimeUnix: "2026-07-02T10:55:00.000Z",
				},
				{
					serviceName: "cloudflare/example.com",
					bucket: "2026-07-02T11:00:00.000Z",
					requests: 50,
					datapoints: 10,
					lastTimeUnix: "2026-07-02T11:40:00.000Z",
				},
			],
			// String-encoded like a BYO-CH response — exercises the CHNumber coercion.
			statsRows: [{ previousRequests: "120.4", firewallBlockedEvents: "30" }],
			calls: [],
		}
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			const service = yield* CloudflareAnalyticsService
			const usage = yield* service.getUsage(ORG)

			assert.strictEqual(usage.windowEnd, T0)
			assert.strictEqual(usage.windowStart, T0 - 24 * 60 * MIN)
			assert.strictEqual(usage.bucketSeconds, 3600)
			assert.strictEqual(usage.totalRequests, 192)
			assert.strictEqual(usage.previousTotalRequests, 120)
			assert.strictEqual(usage.firewallBlockedEvents, 30)

			assert.strictEqual(usage.services.length, 2)
			const zone = nth(usage.services, 0)
			assert.strictEqual(zone.kind, "zone")
			assert.strictEqual(zone.serviceName, "cloudflare/example.com")
			assert.strictEqual(zone.displayName, "example.com")
			assert.strictEqual(zone.totalRequests, 150)
			assert.strictEqual(zone.totalDatapoints, 34)
			assert.strictEqual(zone.lastDataAt, Date.parse("2026-07-02T11:40:00.000Z"))
			assert.strictEqual(zone.buckets.length, 2)
			assert.strictEqual(nth(zone.buckets, 0)?.bucketStart, Date.parse("2026-07-02T10:00:00.000Z"))
			assert.strictEqual(nth(zone.buckets, 0)?.requests, 100)

			const worker = nth(usage.services, 1)
			assert.strictEqual(worker.kind, "worker")
			assert.strictEqual(worker.displayName, "my-worker")
			assert.strictEqual(worker.totalRequests, 42)

			// This org has no BYO-CH settings row (managed/Tinybird), so the gateway wrote its
			// metrics to Tinybird — both reads (usage + stats) must route to the ingest config.
			assert.strictEqual(queryStub.calls.length, 2)
			for (const call of queryStub.calls) {
				assert.strictEqual(call.options?.route, "ingest")
				assert.strictEqual(call.options?.profile, "aggregation")
				assert.strictEqual(call.orgId, ORG)
			}
		}).pipe(Effect.provide(makeLayer(testDb, captured, {}, {}, queryStub)))
	})

	it.effect("getUsage reads the org's own warehouse for a write-ready BYO-CH org", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const queryStub: CompiledQueryStub = { rows: [], calls: [] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			// Connected + schema_version == running version → gateway routes metrics to the
			// org's own ClickHouse, so the read must NOT route to the ingest (Tinybird) config.
			yield* seedByoClickHouse()
			const service = yield* CloudflareAnalyticsService
			yield* service.getUsage(ORG)

			assert.strictEqual(queryStub.calls.length, 2)
			for (const call of queryStub.calls) {
				assert.notStrictEqual(call.options?.route, "ingest")
			}
		}).pipe(Effect.provide(makeLayer(testDb, captured, {}, {}, queryStub)))
	})

	it.effect("getUsage pins to ingest config for a drifted (not-ready) BYO-CH org", () => {
		const testDb = freshDb()
		const captured: CapturedIngest[] = []
		const queryStub: CompiledQueryStub = { rows: [], calls: [] }
		return Effect.gen(function* () {
			yield* TestClock.setTime(T0)
			yield* seedConnection()
			// Stale schema_version → gateway falls back to Tinybird for this org's metrics,
			// so the read must route to the ingest config (its own CH would be empty).
			yield* seedByoClickHouse({ schemaVersion: "stale-schema-version" })
			const service = yield* CloudflareAnalyticsService
			yield* service.getUsage(ORG)

			assert.strictEqual(queryStub.calls.length, 2)
			for (const call of queryStub.calls) {
				assert.strictEqual(call.options?.route, "ingest")
			}
		}).pipe(Effect.provide(makeLayer(testDb, captured, {}, {}, queryStub)))
	})
})
