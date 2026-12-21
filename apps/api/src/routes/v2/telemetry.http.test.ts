import { afterAll, beforeAll, afterEach, describe, expect, it } from "@effect/vitest"
import { OrgId, SessionId, UserId, WarehouseQueryError } from "@maple/domain/http"
import { MapleApiV2, SessionReplayPublicId } from "@maple/domain/http/v2"
import { QueryEngineExecuteResponse, type QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import {
	ConfigProvider,
	Context,
	Effect,
	Layer,
	ManagedRuntime,
	Option,
	Schema,
	Array as Arr,
	String as Str,
} from "effect"
import { HttpRouter, HttpServer } from "effect/http"
import { HttpApi, HttpApiBuilder } from "effect/http-api"
import { EnvTestLive } from "@maple/backend-testing/env-test-support"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import {
	WarehouseQueryService,
	type WarehouseQueryServiceApi,
} from "@maple/backend-core/warehouse/WarehouseQueryService"
import { ApiAuthorizationV2Live } from "@maple/backend-core/auth/ApiAuthorizationV2Live"
import { AuditLogService } from "@maple/backend-core/audit/AuditLogService"
import { ApiKeysService } from "@maple/backend-core/org/ApiKeysService"
import { AuthService } from "@maple/backend-core/auth/AuthService"
import { DashboardPersistenceService } from "@maple/backend-observability/dashboards/DashboardPersistenceService"
import { LiveActivitiesService } from "@maple/backend-notifications/push/LiveActivitiesService"
import { MobileDevicesService } from "@maple/backend-notifications/push/MobileDevicesService"
import { SharedDashboardService } from "@maple/backend-observability/dashboards/SharedDashboardService"
import {
	QueryEngineService,
	type QueryEngineServiceApi,
} from "@maple/backend-core/warehouse/QueryEngineService"
import { V2TransportErrorBoundaryLive } from "./error-envelope"
import { ApiV2RateLimiterAllowAllLayer, makeWarehouseServiceStub } from "./v2-test-support"
import { BucketCacheService } from "@maple/query-engine/caching"
import { EdgeCacheService } from "@maple/cache"
import { CacheBackendLive } from "@maple/backend-platform/CacheBackendLive"
import {
	fakeCompiledQuery,
	type CompiledQueryFirstStub,
	type CompiledQueryStub,
	type WarehouseServiceStubOverrides,
} from "@maple/backend-core/warehouse/warehouse-test-support"
import { TelemetryReadService } from "@maple/backend-core/warehouse/TelemetryReadService"
import { SessionReplayReadService } from "@maple/backend-observability/session-replays/SessionReplayReadService"
import {
	ReplayBlobStore,
	replayObjectKey,
} from "@maple/backend-observability/session-replays/ReplayBlobStore"
import { type ObjectStore, ReplayBlobBucket } from "@maple/backend-platform/bindings"
import {
	HttpV2EnvironmentsLive,
	HttpV2LogsLive,
	HttpV2MetricsLive,
	HttpV2ServiceMapLive,
	HttpV2ServicesLive,
	HttpV2TracesLive,
} from "./telemetry.http"
import { HttpV2SessionReplaysLive } from "./session-replays.http"
import { HttpV2DashboardsLive } from "./dashboards.http"
import { DashboardWidgetDataService } from "@maple/backend-observability/dashboards/DashboardWidgetDataService"
import { PromqlQueryService } from "@maple/backend-core/promql/PromqlQueryService"
import { telemetryWorkload, timeTelemetryRead } from "@maple/backend-testing/telemetry-workload"
import {
	clickhouseE2eEnabled,
	uniqueDatabase,
	clickhouseExec,
	applyRealMigrations,
} from "@maple/backend-testing/clickhouse-e2e-support"
import { compiledQueryOf, normalizeSqlForClickHouseClient } from "@maple/query-engine/execution"

const ORG = "org_telemetry_e2e"
const TRACE_ID = "7f3a4b5c6d7e8f901234567890abcdef"
const SPAN_ID = "0123456789abcdef"
const START = "2026-07-15T12:00:00.000Z"
const END = "2026-07-15T13:00:00.000Z"
const allowedWindow = () => ({ start_time: START, end_time: END })
const windowQuery = `start_time=${encodeURIComponent(START)}&end_time=${encodeURIComponent(END)}`

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const testConfig = () =>
	ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			PORT: "3490",
			MCP_PORT: "3491",
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 1).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
			INTERNAL_SERVICE_TOKEN: "test-internal-token",
		}),
	)

const logRow = {
	timestamp: "2026-07-15 12:00:01.123",
	exactTimestamp: "2026-07-15 12:00:01.123456789",
	severityText: "ERROR",
	severityNumber: 17,
	serviceName: "api",
	body: "checkout failed",
	traceId: TRACE_ID,
	spanId: SPAN_ID,
	scopeName: "",
	scopeVersion: "",
	recordIdentity: "00112233445566778899AABBCCDDEEFF",
	logAttributes: JSON.stringify({ "error.type": "Timeout" }),
	resourceAttributes: JSON.stringify({ "service.namespace": "checkout" }),
	// This read does not ask for the columns migration 0085 added.
	observedTimestamp: null,
	eventName: "",
	droppedAttributesCount: null,
}

const hierarchyRow = {
	traceId: TRACE_ID,
	spanId: SPAN_ID,
	parentSpanId: "",
	spanName: "GET /checkout",
	rawSpanName: "http.server GET",
	serviceName: "api",
	spanKind: "Server",
	durationMs: 42.5,
	startTime: "2026-07-15 12:00:00.000",
	statusCode: "Error",
	statusMessage: "timeout",
	spanAttributes: JSON.stringify({ "http.route": "/checkout" }),
	resourceAttributes: JSON.stringify({ "deployment.environment.name": "production" }),
	relationship: "related",
}

/** A read of one trace's spans: `traces` seeked through the `trace_index` subquery. */
const readsTraceSpans = (sql: string) => /\bFROM traces\b/.test(sql) && Str.includes("FROM trace_index")(sql)

const rowsForSql = (sql: string): ReadonlyArray<Record<string, unknown>> => {
	if (Str.includes("FROM trace_list_mv")(sql)) {
		const rows = [
			{
				traceId: TRACE_ID,
				startTime: "2026-07-15 12:00:00",
				durationMs: 42.5,
				rootSpanName: "GET /checkout",
				rootSpanKind: "Server",
				rootServiceName: "api",
				statusCode: "Error",
				hasError: 1,
				deploymentEnvironment: "production",
				serviceNamespace: "checkout",
				httpMethod: "GET",
				httpRoute: "/checkout",
				httpStatusCode: "500",
			},
			{
				traceId: "6f3a4b5c6d7e8f901234567890abcdef",
				startTime: "2026-07-15 11:59:00",
				durationMs: 10,
				rootSpanName: "GET /health",
				rootSpanKind: "Server",
				rootServiceName: "api",
				statusCode: "Ok",
				hasError: 0,
				deploymentEnvironment: "production",
				serviceNamespace: "checkout",
				httpMethod: "GET",
				httpRoute: "/health",
				httpStatusCode: "200",
			},
		]
		return Str.includes("TraceId <")(sql) ? rows.slice(1) : rows
	}
	if (readsTraceSpans(sql) && Str.includes("AS relationship")(sql)) return [hierarchyRow]
	if (readsTraceSpans(sql) && Str.includes("toJSONString(traces.SpanAttributes)")(sql)) {
		return [
			{
				...hierarchyRow,
				spanAttributes: JSON.stringify({ "http.route": "/checkout", "error.type": "Timeout" }),
				resourceAttributes: JSON.stringify({ "service.name": "api" }),
				// The rest of `spanDetailQuery`'s columns: no events, links or scope.
				traceState: "",
				sampleRate: 1,
				resourceSchemaUrl: "",
				scopeSchemaUrl: "",
				scopeName: "",
				scopeVersion: "",
				scopeAttributes: "{}",
				flags: null,
				droppedAttributesCount: null,
				droppedEventsCount: null,
				droppedLinksCount: null,
				spanStart: "2026-07-15 12:00:00.000000000",
				eventsTimestamp: "[]",
				eventsName: "[]",
				eventsAttributes: "[]",
				linksTraceId: "[]",
				linksSpanId: "[]",
				linksTraceState: "[]",
				linksAttributes: "[]",
			},
		]
	}
	if (Str.includes("FROM logs")(sql)) return [logRow]
	if (Str.includes("FROM metric_catalog")(sql)) {
		return [
			{
				metricName: "http.server.duration",
				metricType: "histogram",
				serviceName: "api",
				metricDescription: "HTTP server duration",
				metricUnit: "ms",
				dataPointCount: "42",
				firstSeen: "2026-07-15 12:00:00",
				lastSeen: "2026-07-15 12:59:00",
				isMonotonic: "0",
			},
		]
	}
	if (Str.includes("AS baselineP95LatencyMs")(sql)) {
		return [
			// Two rows for one service: the catalog aggregates namespaces under a
			// single name, so the busiest baseline row has to win rather than the
			// last one read.
			{
				serviceName: "api",
				serviceNamespace: "checkout",
				environment: "production",
				baselineP95LatencyMs: "35",
				baselineSpanCount: "5000",
			},
			{
				serviceName: "api",
				serviceNamespace: "internal",
				environment: "production",
				baselineP95LatencyMs: "900",
				baselineSpanCount: "120",
			},
		]
	}
	// Before the catalog branch below: both read `service_overview_spans`, and
	// the environments listing projects a single column the catalog rows would
	// not decode against.
	if (Str.includes("AS environment")(sql)) {
		return [{ environment: "production" }, { environment: "staging" }]
	}
	// The per-operation sparkline read the dashboard's Operations list carries.
	if (Str.includes("service_operations_minutely")(sql) && Str.includes("AS bucket")(sql)) {
		return [{ bucket: "2026-07-15 12:00:00", spanName: "GET /checkout", count: "8" }]
	}
	if (Str.includes("bSpanName")(sql) || Str.includes("service_operations_minutely")(sql)) {
		return [
			{
				spanName: "GET /checkout",
				spanCount: "8",
				estimatedSpanCount: "16",
				errorCount: "2",
				estimatedErrorCount: "4",
				errorRate: "0.25",
				avgDurationMs: "20",
				p50DurationMs: "12",
				p95DurationMs: "38",
				p99DurationMs: "49",
			},
		]
	}
	if (Str.includes("FROM service_overview_spans")(sql)) {
		return [
			{
				serviceName: "api",
				serviceNamespaces: ["checkout"],
				deploymentEnvironments: ["production"],
				spanCount: "10",
				errorCount: "2",
				estimatedErrorCount: "4",
				estimatedSpanCount: "20",
				p50LatencyMs: "10",
				p95LatencyMs: "40",
				p99LatencyMs: "50",
			},
		]
	}
	if (Str.includes("service_map_edges_hourly")(sql)) {
		return [
			{
				sourceService: "api",
				targetService: "payments",
				callCount: "10",
				errorCount: "2",
				avgDurationMs: "12.5",
				maxDurationMs: "30",
				estimatedSpanCount: "20",
			},
		]
	}
	return []
}

const stubRows: CompiledQueryStub = (_tenant, compiled) =>
	compiledQueryOf(compiled)
		.decodeRows(rowsForSql(compiledQueryOf(compiled).sql))
		.pipe(Effect.orDie)

const stubFirstRow: CompiledQueryFirstStub = (_tenant, compiled) =>
	compiledQueryOf(compiled)
		.decodeRows(rowsForSql(compiledQueryOf(compiled).sql))
		.pipe(
			Effect.orDie,
			Effect.map((rows) => Arr.head(rows)),
		)

/** The fixture warehouse, with some methods replaced by a test that observes them. */
const warehouseStubWith = (overrides: WarehouseServiceStubOverrides = {}) =>
	makeWarehouseServiceStub({
		query: () => Effect.die(new Error("unexpected named query")),
		compiledQuery: stubRows,
		compiledQueryFirst: stubFirstRow,
		ingest: () => Effect.void,
		...overrides,
	})

const warehouseStub = warehouseStubWith()

const queryEngineStub = {
	execute: (_tenant, request) => {
		if (request.query.kind === "breakdown") {
			return Effect.succeed(
				new QueryEngineExecuteResponse({
					result: {
						kind: "breakdown",
						source: request.query.source,
						data: [{ name: "api", value: 42 }],
					},
				}),
			)
		}
		if (
			request.query.kind === "timeseries" &&
			"allMetrics" in request.query &&
			request.query.allMetrics
		) {
			return Effect.succeed(
				new QueryEngineExecuteResponse({
					result: {
						kind: "timeseries",
						source: request.query.source,
						data: [
							{
								bucket: "2026-07-15 12:00:00",
								series: {
									count: 10,
									estimated_span_count: 20,
									error_rate: 0.2,
									p50_duration: 10,
									p95_duration: 40,
									p99_duration: 50,
									apdex: 0.9,
								},
							},
						],
					},
				}),
			)
		}
		if (request.query.kind !== "timeseries") {
			return Effect.die(new Error(`no fixture for a ${request.query.kind} query`))
		}
		return Effect.succeed(
			new QueryEngineExecuteResponse({
				result: {
					kind: "timeseries",
					source: request.query.source,
					data: [{ bucket: "2026-07-15 12:00:00", series: { all: 42 } }],
				},
			}),
		)
	},
	evaluate: () => Effect.die(new Error("not used")),
	evaluateSeries: () => Effect.die(new Error("not used")),
	cachedDirect: (_tenant, _route, _payload, effect) => effect,
} satisfies QueryEngineServiceApi

const makeHarness = (
	warehouseService: WarehouseQueryServiceApi = warehouseStub,
	/** `"engine"` runs the real query engine over `warehouseService`. */
	queryEngineService: QueryEngineServiceApi | "engine" = queryEngineStub,
	replayBucket?: ObjectStore,
) => {
	const testDb = createTestDb(createdDbs)
	const envLive = EnvTestLive.pipe(Layer.provideMerge(testConfig()))
	const servicesLive = Layer.mergeAll(
		ApiKeysService.layer,
		AuthService.layer,
		DashboardPersistenceService.layer,
		SharedDashboardService.layer,
		// Not read by any telemetry route, but the v2 group layer is built as one
		// unit, so a group this suite never calls still has to resolve.
		MobileDevicesService.layer,
		LiveActivitiesService.layer,
	).pipe(Layer.provideMerge(Layer.mergeAll(envLive, testDb.layer)))
	const warehouseLive = Layer.succeed(WarehouseQueryService, warehouseService)
	const edgeCacheLive = EdgeCacheService.layer.pipe(Layer.provide(CacheBackendLive))
	const queryEngineLive =
		queryEngineService === "engine"
			? Layer.effect(QueryEngineService, QueryEngineService.make).pipe(
					Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
					Layer.provide(warehouseLive),
					Layer.provide(edgeCacheLive),
					Layer.provide(BucketCacheService.layer.pipe(Layer.provide(edgeCacheLive))),
					Layer.provide(testConfig()),
				)
			: Layer.succeed(QueryEngineService, queryEngineService)
	const telemetryLive = Layer.mergeAll(warehouseLive, queryEngineLive)
	const routes = HttpApiBuilder.layer(
		HttpApi.make("MapleApiV2").add(
			MapleApiV2.groups.dashboards,
			MapleApiV2.groups.traces,
			MapleApiV2.groups.logs,
			MapleApiV2.groups.metrics,
			MapleApiV2.groups.services,
			MapleApiV2.groups.serviceMap,
			MapleApiV2.groups.environments,
			MapleApiV2.groups.sessionReplays,
		),
	).pipe(
		Layer.provide(
			Layer.mergeAll(
				Layer.mergeAll(
					HttpV2TracesLive,
					HttpV2LogsLive,
					HttpV2MetricsLive,
					HttpV2ServicesLive,
					HttpV2ServiceMapLive,
					HttpV2EnvironmentsLive,
				).pipe(Layer.provide(Layer.effect(TelemetryReadService, TelemetryReadService.make))),
				HttpV2DashboardsLive.pipe(
					Layer.provide(
						Layer.effect(DashboardWidgetDataService, DashboardWidgetDataService.make).pipe(
							Layer.provide(Layer.effect(PromqlQueryService, PromqlQueryService.make)),
						),
					),
				),
				HttpV2SessionReplaysLive.pipe(
					Layer.provide(
						Layer.effect(SessionReplayReadService, SessionReplayReadService.make).pipe(
							Layer.provide(
								replayBucket === undefined
									? ReplayBlobStore.layer
									: ReplayBlobStore.layer.pipe(
											Layer.provide(Layer.succeed(ReplayBlobBucket, replayBucket)),
										),
							),
						),
					),
				),
			),
		),
		Layer.provide(telemetryLive),
		Layer.provide(V2TransportErrorBoundaryLive),
		Layer.provideMerge(ApiAuthorizationV2Live),
		Layer.provideMerge(AuditLogService.layerMemory),
		Layer.provideMerge(ApiV2RateLimiterAllowAllLayer),
		Layer.provideMerge(servicesLive),
	)
	const { handler, dispose: disposeHandler } = HttpRouter.toWebHandler(
		routes.pipe(Layer.provide(HttpServer.layerServices)),
		{ disableLogger: true },
	)
	const runtime = ManagedRuntime.make(servicesLive)
	const org = Schema.decodeSync(OrgId)(ORG)
	const user = Schema.decodeSync(UserId)("user_telemetry_e2e")
	const bootstrapKey = (scopes?: ReadonlyArray<string>, roles?: ReadonlyArray<string>) =>
		runtime.runPromise(
			Effect.gen(function* () {
				const service = yield* ApiKeysService
				return yield* service.create(org, user, {
					name: "telemetry-test",
					...Option.match(Option.fromUndefinedOr(scopes), {
						onNone: () => undefined,
						onSome: (scopes) => ({ scopes }),
					}),
					...Option.match(Option.fromUndefinedOr(roles), {
						onNone: () => undefined,
						onSome: (roles) => ({
							metadataJson: { source: "maple_cli", roles, deviceName: "laptop" },
						}),
					}),
				})
			}),
		)
	const request = async (method: string, path: string, token: string, body?: unknown) => {
		const response = await handler(
			new Request(`http://maple.test${path}`, {
				method,
				headers: {
					authorization: `Bearer ${token}`,
					...(body ? { "content-type": "application/json" } : undefined),
				},
				...(body ? { body: JSON.stringify(body) } : undefined),
			}),
			Context.empty(),
		)
		const text = await response.text()
		return { status: response.status, body: text ? JSON.parse(text) : null }
	}
	return {
		bootstrapKey,
		request,
		dispose: async () => {
			await disposeHandler()
			await runtime.dispose()
		},
	}
}

describe("v2 telemetry reads over HTTP", () => {
	it("serves trace, log, metric, service, and service-map reads", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey()
		const bounds = { start_time: START, end_time: END }

		const traces = await harness.request("POST", "/v2/traces/search", key.secret, bounds)
		expect(traces.status).toBe(200)
		expect(traces.body.data[0]).toMatchObject({
			object: "trace",
			id: TRACE_ID,
			root_has_error: true,
		})
		const traceSeries = await harness.request("POST", "/v2/traces/timeseries", key.secret, {
			...bounds,
			aggregation: "count",
		})
		expect(traceSeries.body).toMatchObject({ object: "trace_timeseries", aggregation: "count" })
		const traceBreakdown = await harness.request("POST", "/v2/traces/breakdown", key.secret, {
			...bounds,
			aggregation: "count",
			group_by: "service",
		})
		expect(traceBreakdown.body.data[0]).toEqual({ name: "api", value: 42 })

		const trace = await harness.request("GET", `/v2/traces/${TRACE_ID}`, key.secret)
		expect(trace.status).toBe(200)
		expect(trace.body.spans).toHaveLength(1)
		expect(trace.body.truncated).toBe(false)

		const span = await harness.request("GET", `/v2/traces/${TRACE_ID}/spans/${SPAN_ID}`, key.secret)
		expect(span.status).toBe(200)
		expect(span.body.attributes["error.type"]).toBe("Timeout")

		const logs = await harness.request("POST", "/v2/logs/search", key.secret, bounds)
		expect(logs.status).toBe(200)
		expect(logs.body.data[0].id.startsWith("log_")).toBe(true)
		const log = await harness.request("GET", `/v2/logs/${logs.body.data[0].id}`, key.secret)
		expect(log.status).toBe(200)
		expect(log.body.trace_id).toBe(TRACE_ID)
		const logSeries = await harness.request("POST", "/v2/logs/timeseries", key.secret, {
			...bounds,
			aggregation: "count",
		})
		expect(logSeries.body.object).toBe("log_timeseries")
		const logBreakdown = await harness.request("POST", "/v2/logs/breakdown", key.secret, {
			...bounds,
			aggregation: "count",
			group_by: "service",
		})
		expect(logBreakdown.body.object).toBe("log_breakdown")

		const metrics = await harness.request("GET", `/v2/metrics?${windowQuery}`, key.secret)
		expect(metrics.status).toBe(200)
		expect(metrics.body.data[0].data_point_count).toBe(42)

		const metricSeries = await harness.request("POST", "/v2/metrics/timeseries", key.secret, {
			...bounds,
			aggregation: "avg",
			filters: { metric_name: "http.server.duration", metric_type: "histogram" },
		})
		expect(metricSeries.status).toBe(200)
		expect(metricSeries.body.series[0]).toEqual({
			group: null,
			points: [{ timestamp: START, value: 42 }],
		})
		const metricBreakdown = await harness.request("POST", "/v2/metrics/breakdown", key.secret, {
			...bounds,
			aggregation: "avg",
			group_by: "service",
			filters: { metric_name: "http.server.duration", metric_type: "histogram" },
		})
		expect(metricBreakdown.body.object).toBe("metric_breakdown")

		const services = await harness.request("GET", `/v2/services?${windowQuery}`, key.secret)
		expect(services.status).toBe(200)
		expect(services.body.data[0]).toMatchObject({
			name: "api",
			has_sampling: true,
			span_count: 10,
			baseline_p95_latency_ms: 35,
			baseline_span_count: 5000,
		})
		const service = await harness.request("GET", `/v2/services/api?${windowQuery}`, key.secret)
		expect(service.status).toBe(200)

		// One round-trip for the phone's service detail: the same summary row the
		// retrieve returns, every golden signal per bucket, and the busiest
		// operations — with the bucket the caller asked for echoed back.
		const overview = await harness.request(
			"GET",
			`/v2/services/api/overview?${windowQuery}&bucket_seconds=120`,
			key.secret,
		)
		expect(overview.status, JSON.stringify(overview.body)).toBe(200)
		expect(overview.body).toMatchObject({
			object: "service_overview",
			service: { name: "api", span_count: 10, baseline_p95_latency_ms: 35 },
			start_time: START,
			end_time: END,
			bucket_seconds: 120,
		})
		expect(overview.body.points).toEqual([
			{
				timestamp: START,
				span_count: 10,
				estimated_span_count: 20,
				error_rate: 0.2,
				p50_latency_ms: 10,
				p95_latency_ms: 40,
				p99_latency_ms: 50,
			},
		])
		expect(overview.body.operations).toEqual([
			{
				name: "GET /checkout",
				span_count: 8,
				estimated_span_count: 16,
				error_count: 2,
				error_rate: 0.25,
				p50_latency_ms: 12,
				p95_latency_ms: 38,
				p99_latency_ms: 49,
			},
		])
		const tooManyBuckets = await harness.request(
			"GET",
			`/v2/services/api/overview?${windowQuery}&bucket_seconds=1`,
			key.secret,
		)
		expect(tooManyBuckets.status).toBe(400)

		const serviceMap = await harness.request("GET", `/v2/service_map?${windowQuery}`, key.secret)
		expect(serviceMap.status).toBe(200)
		// `max_duration_ms` included on purpose: this stub is not typechecked
		// (see the partial-stub gap), so a renamed row field only ever surfaces as
		// a decode failure here. Asserting the value keeps the fixture honest.
		expect(serviceMap.body.edges[0]).toMatchObject({
			source_service: "api",
			target_service: "payments",
			max_duration_ms: 30,
		})

		const annualWindow = "start_time=2025-07-16T12%3A00%3A00.000Z&end_time=2026-07-15T12%3A00%3A00.000Z"
		const annualServices = await harness.request("GET", `/v2/services?${annualWindow}`, key.secret)
		expect(annualServices.status, JSON.stringify(annualServices.body)).toBe(200)
		expect((await harness.request("GET", `/v2/service_map?${annualWindow}`, key.secret)).status).toBe(200)

		const tooWide = "start_time=2025-07-14T12%3A00%3A00.000Z&end_time=2026-07-15T12%3A00%3A00.000Z"
		expect((await harness.request("GET", `/v2/services?${tooWide}`, key.secret)).status).toBe(400)
		expect((await harness.request("GET", `/v2/service_map?${tooWide}`, key.secret)).status).toBe(400)

		await harness.dispose()
	})

	it("lets an analyst search traces, a POST that only reads", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(undefined, ["org:analyst"])
		const searched = await harness.request("POST", "/v2/traces/search", key.secret, {
			start_time: START,
			end_time: END,
		})
		expect(searched.status).toBe(200)
		expect(searched.body.data[0]).toMatchObject({ object: "trace", id: TRACE_ID })
	})

	it("requires windows, validates log IDs, and treats telemetry POSTs as scoped reads", async () => {
		const harness = makeHarness()
		const tracesKey = await harness.bootstrapKey(["traces:read"])
		const allowed = await harness.request("POST", "/v2/traces/search", tracesKey.secret, {
			start_time: START,
			end_time: END,
		})
		expect(allowed.status).toBe(200)
		for (const [path, body] of [
			["/v2/traces/timeseries", { ...allowedWindow(), aggregation: "count" }],
			["/v2/traces/breakdown", { ...allowedWindow(), aggregation: "count", group_by: "service" }],
		] as const) {
			expect((await harness.request("POST", path, tracesKey.secret, body)).status).toBe(200)
		}
		const denied = await harness.request("POST", "/v2/logs/search", tracesKey.secret, {
			start_time: START,
			end_time: END,
		})
		expect(denied.status).toBe(403)
		const logsKey = await harness.bootstrapKey(["logs:read"])
		for (const [path, body] of [
			["/v2/logs/search", allowedWindow()],
			["/v2/logs/timeseries", { ...allowedWindow(), aggregation: "count" }],
			["/v2/logs/breakdown", { ...allowedWindow(), aggregation: "count", group_by: "service" }],
		] as const) {
			expect((await harness.request("POST", path, logsKey.secret, body)).status).toBe(200)
		}
		const metricsKey = await harness.bootstrapKey(["metrics:read"])
		for (const [path, body] of [
			[
				"/v2/metrics/timeseries",
				{
					...allowedWindow(),
					aggregation: "avg",
					filters: { metric_name: "http.server.duration", metric_type: "histogram" },
				},
			],
			[
				"/v2/metrics/breakdown",
				{
					...allowedWindow(),
					aggregation: "avg",
					group_by: "service",
					filters: { metric_name: "http.server.duration", metric_type: "histogram" },
				},
			],
		] as const) {
			expect((await harness.request("POST", path, metricsKey.secret, body)).status).toBe(200)
		}
		const missingWindow = await harness.request("POST", "/v2/traces/search", tracesKey.secret, {})
		expect(missingWindow.status).toBe(400)
		const firstPage = await harness.request("POST", "/v2/traces/search", tracesKey.secret, {
			start_time: START,
			end_time: END,
			limit: 1,
		})
		expect(firstPage.body.has_more).toBe(true)
		const secondPage = await harness.request("POST", "/v2/traces/search", tracesKey.secret, {
			start_time: START,
			end_time: END,
			limit: 1,
			cursor: firstPage.body.next_cursor,
		})
		expect(secondPage.body.data[0].id).toBe("6f3a4b5c6d7e8f901234567890abcdef")
		const badCursor = await harness.request("POST", "/v2/traces/search", tracesKey.secret, {
			start_time: START,
			end_time: END,
			cursor: "garbage",
		})
		expect(badCursor.status).toBe(400)
		const oversizedWindow = await harness.request("POST", "/v2/traces/search", tracesKey.secret, {
			start_time: "2026-01-01T00:00:00.000Z",
			end_time: "2026-02-02T00:00:00.000Z",
		})
		expect(oversizedWindow.status).toBe(400)
		expect(oversizedWindow.body.error.code).toBe("time_range_too_large")
		const rootKey = await harness.bootstrapKey()
		const malformedLog = await harness.request("GET", "/v2/logs/log_bad", rootKey.secret)
		expect(malformedLog.status).toBe(400)
		const removedQuery = await harness.request("POST", "/v2/query", rootKey.secret, {
			start_time: START,
			end_time: END,
			query: { kind: "raw_sql", sql: "SELECT * FROM traces WHERE $__orgFilter" },
		})
		expect(removedQuery.status).toBe(404)
		await harness.dispose()
	})

	it("preserves fractional bounds and reads complete traces by their sorting-key identity", async () => {
		const observedSql: string[] = []
		const observingWarehouse = warehouseStubWith({
			compiledQuery: (tenant, compiled, options) => {
				observedSql.push(compiledQueryOf(compiled).sql)
				return stubRows(tenant, compiled, options)
			},
			compiledQueryFirst: (tenant, compiled, options) => {
				observedSql.push(compiledQueryOf(compiled).sql)
				return stubFirstRow(tenant, compiled, options)
			},
		})
		const harness = makeHarness(observingWarehouse)
		const key = await harness.bootstrapKey()

		const logs = await harness.request("POST", "/v2/logs/search", key.secret, {
			start_time: "2026-07-15T12:00:00.900Z",
			end_time: "2026-07-15T12:00:01.100Z",
		})
		expect(logs.status).toBe(200)
		const logSql = Option.getOrUndefined(
			Arr.findFirst(observedSql, (sql) => Str.includes("FROM logs")(sql)),
		)
		expect(logSql).toContain("'2026-07-15 12:00:00.900'")
		expect(logSql).toContain("'2026-07-15 12:00:01.100'")

		observedSql.length = 0
		const trace = await harness.request("GET", `/v2/traces/${TRACE_ID}`, key.secret)
		expect(trace.status).toBe(200)
		const hierarchySql = Option.getOrUndefined(
			Arr.findFirst(observedSql, (sql) => readsTraceSpans(sql) && Str.includes("AS relationship")(sql)),
		)
		expect(hierarchySql).toContain(`trace_index.TraceId = '${TRACE_ID}'`)
		expect(hierarchySql).not.toContain("Timestamp >=")
		expect(hierarchySql).not.toContain("Timestamp <=")
		expect(hierarchySql).toContain("LIMIT 5001")
		await harness.dispose()
	})

	// Regression: the summary endpoints read the hourly rollups, whose Timestamp
	// is a plain `DateTime`. They were formatting window bounds with millisecond
	// precision, which ClickHouse rejects outright — `GET /v2/services` returned
	// a 500 for three weeks. It survived because this file stubs the warehouse
	// and the SQL-catalog sweep only ever compiles second-precision fixtures, so
	// nothing checked the parameter VALUES the route actually sends.
	it("sends second-precision window bounds to the rollup-backed summary endpoints", async () => {
		const observedSql: string[] = []
		const observingWarehouse = warehouseStubWith({
			compiledQuery: (tenant, compiled, options) => {
				observedSql.push(compiledQueryOf(compiled).sql)
				return stubRows(tenant, compiled, options)
			},
			compiledQueryFirst: (tenant, compiled, options) => {
				observedSql.push(compiledQueryOf(compiled).sql)
				return stubFirstRow(tenant, compiled, options)
			},
		})
		const harness = makeHarness(observingWarehouse)
		const key = await harness.bootstrapKey()

		// Deliberately fractional inbound bounds — the route must round them.
		const services = await harness.request(
			"GET",
			"/v2/services?start_time=2026-07-15T12:00:00.900Z&end_time=2026-07-16T12:00:00.100Z",
			key.secret,
		)
		expect(services.status).toBe(200)

		// The listing compiles two queries against the same rollups — the catalog
		// and the latency baseline — so pick the catalog out by its own alias.
		const catalogSql = Option.getOrUndefined(
			Arr.findFirst(observedSql, (sql) => Str.includes("AS p95LatencyMs")(sql)),
		)
		expect(catalogSql).toBeDefined()
		expect(catalogSql).toContain("'2026-07-15 12:00:00'")
		expect(catalogSql).toContain("'2026-07-16 12:00:00'")
		// A fractional literal is a TYPE_MISMATCH against a DateTime column.
		expect(catalogSql).not.toMatch(/'\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+'/)

		// The baseline covers the seven days before the window, hour-floored so
		// the cache key survives a drifting client window — and second-precision
		// for the same DateTime reason.
		const baselineSql = Option.getOrUndefined(
			Arr.findFirst(observedSql, (sql) => Str.includes("AS baselineP95LatencyMs")(sql)),
		)
		expect(baselineSql).toBeDefined()
		expect(baselineSql).toContain("'2026-07-08 12:00:00'")
		expect(baselineSql).toContain("'2026-07-15 12:00:00'")
		expect(baselineSql).not.toMatch(/'\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d+'/)
		await harness.dispose()
	})

	// Regression: timeseries and breakdowns read the hourly rollups whenever the
	// filters allow, and those floor their bounds through `toDateTime` or compare
	// them against plain `DateTime` columns. Millisecond bounds made every
	// unfiltered `POST /v2/logs/breakdown` fail with `Cannot parse string '…576'
	// as DateTime`. The query engine is stubbed here, so check what reaches it.
	it("sends second-precision window bounds to the timeseries and breakdown queries", async () => {
		const observedWindows: Array<{ path: string; startTime: string; endTime: string }> = []
		let currentPath = ""
		const queryEngine: QueryEngineServiceApi = {
			...queryEngineStub,
			execute: (tenant, request) => {
				observedWindows.push({
					path: currentPath,
					startTime: request.startTime,
					endTime: request.endTime,
				})
				return queryEngineStub.execute(tenant, request)
			},
		}
		const harness = makeHarness(warehouseStub, queryEngine)
		const key = await harness.bootstrapKey()
		const bounds = { start_time: "2026-07-15T08:30:00.576Z", end_time: "2026-07-15T12:15:00.100Z" }
		const metricFilters = { metric_name: "http.server.duration", metric_type: "histogram" }

		for (const [path, body] of [
			["/v2/traces/timeseries", { ...bounds, aggregation: "count" }],
			["/v2/traces/breakdown", { ...bounds, aggregation: "count", group_by: "service" }],
			["/v2/logs/timeseries", { ...bounds, aggregation: "count" }],
			["/v2/logs/breakdown", { ...bounds, aggregation: "count", group_by: "service" }],
			["/v2/metrics/timeseries", { ...bounds, aggregation: "avg", filters: metricFilters }],
			[
				"/v2/metrics/breakdown",
				{ ...bounds, aggregation: "avg", group_by: "service", filters: metricFilters },
			],
		] as const) {
			currentPath = path
			const response = await harness.request("POST", path, key.secret, body)
			expect(response.status, path).toBe(200)
		}

		expect(Arr.map(observedWindows, (window) => window.path)).toEqual([
			"/v2/traces/timeseries",
			"/v2/traces/breakdown",
			"/v2/logs/timeseries",
			"/v2/logs/breakdown",
			"/v2/metrics/timeseries",
			"/v2/metrics/breakdown",
		])
		for (const window of observedWindows) {
			expect(window, window.path).toMatchObject({
				startTime: "2026-07-15 08:30:00",
				endTime: "2026-07-15 12:15:00",
			})
		}
		await harness.dispose()
	})

	// Regression: without `rootSpansOnly` the overview series skipped the
	// service-overview rollups and scanned every raw span of the service, which
	// took 23s+ for a busy service on the phone's service detail screen.
	it("reads the overview series from entry spans", async () => {
		const observedFilters: Array<Record<string, unknown> | undefined> = []
		const queryEngine: QueryEngineServiceApi = {
			...queryEngineStub,
			execute: (tenant, request) => {
				observedFilters.push("filters" in request.query ? request.query.filters : undefined)
				return queryEngineStub.execute(tenant, request)
			},
		}
		const harness = makeHarness(warehouseStub, queryEngine)
		const key = await harness.bootstrapKey()
		const response = await harness.request(
			"GET",
			`/v2/services/api/overview?${windowQuery}&bucket_seconds=120&deployment_environment=production`,
			key.secret,
		)
		expect(response.status, JSON.stringify(response.body)).toBe(200)
		expect(observedFilters).toEqual([
			{ serviceName: "api", rootSpansOnly: true, environments: ["production"] },
		])
		await harness.dispose()
	})

	it("enforces signal query windows, bucket budgets, and breakdown narrowing", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["traces:read"])
		const searchTooWide = await harness.request("POST", "/v2/traces/search", key.secret, {
			start_time: "2026-07-01T00:00:00.000Z",
			end_time: "2026-07-09T00:00:00.000Z",
		})
		expect(searchTooWide.body.error.code).toBe("time_range_too_large")

		const timeseriesTooWide = await harness.request("POST", "/v2/traces/timeseries", key.secret, {
			start_time: "2026-05-31T00:00:00.000Z",
			end_time: "2026-07-03T00:00:00.000Z",
			aggregation: "count",
		})
		expect(timeseriesTooWide.body.error.code).toBe("time_range_too_large")
		const tooManyBuckets = await harness.request("POST", "/v2/traces/timeseries", key.secret, {
			...allowedWindow(),
			aggregation: "count",
			bucket_seconds: 1,
		})
		expect(tooManyBuckets.body.error).toMatchObject({
			code: "bucket_count_too_large",
			param: "bucket_seconds",
		})

		const wideBreakdown = {
			start_time: "2026-07-01T00:00:00.000Z",
			end_time: "2026-07-02T01:00:00.000Z",
			aggregation: "count",
			group_by: "service",
		}
		const unfiltered = await harness.request("POST", "/v2/traces/breakdown", key.secret, wideBreakdown)
		expect(unfiltered.body.error).toMatchObject({
			code: "breakdown_filter_required",
			param: "filters",
		})
		const filtered = await harness.request("POST", "/v2/traces/breakdown", key.secret, {
			...wideBreakdown,
			filters: { service_name: "api" },
		})
		expect(filtered.status).toBe(200)
		const breakdownTooWide = await harness.request("POST", "/v2/traces/breakdown", key.secret, {
			...wideBreakdown,
			start_time: "2026-05-31T00:00:00.000Z",
			end_time: "2026-07-03T00:00:00.000Z",
			filters: { service_name: "api" },
		})
		expect(breakdownTooWide.body.error.code).toBe("time_range_too_large")
		await harness.dispose()
	})

	it("maps public trace attribute grouping onto the validated internal query", async () => {
		let observedRequest: QueryEngineExecuteRequest | undefined
		const queryEngine: QueryEngineServiceApi = {
			...queryEngineStub,
			execute: (tenant, request) => {
				observedRequest = request
				return queryEngineStub.execute(tenant, request)
			},
		}
		const harness = makeHarness(warehouseStub, queryEngine)
		const key = await harness.bootstrapKey()
		const response = await harness.request("POST", "/v2/traces/timeseries", key.secret, {
			start_time: START,
			end_time: END,
			aggregation: "count",
			group_by: "attribute",
			group_by_attribute_key: "http.route",
		})
		expect(response.status).toBe(200)
		expect(observedRequest?.query).toMatchObject({
			seriesLimit: 50,
			filters: { groupByAttributeKeys: ["http.route"] },
		})
		const excessiveLimit = await harness.request("POST", "/v2/traces/timeseries", key.secret, {
			start_time: START,
			end_time: END,
			aggregation: "count",
			group_by: "service",
			series_limit: 101,
		})
		expect(excessiveLimit.status).toBe(400)
		await harness.dispose()
	})

	it("coerces BYO-ClickHouse numeric strings before encoding aggregation responses", async () => {
		// A BYO ClickHouse quotes 64-bit numbers, so every metrics row arrives with string values;
		// the real engine reads them, so the coercion is tested where the strings enter.
		const quotedRow = {
			bucket: "2026-07-15 12:00:00",
			groupName: "api",
			value: "42",
			dataPointCount: "1",
			seriesCount: "1",
		}
		const harness = makeHarness(
			warehouseStubWith({
				compiledQuery: (_tenant, compiled) =>
					compiledQueryOf(compiled)
						.decodeRows(
							Str.includes("FROM metrics_")(compiledQueryOf(compiled).sql) ? [quotedRow] : [],
						)
						.pipe(Effect.orDie),
			}),
			"engine",
		)
		const key = await harness.bootstrapKey(["metrics:read"])
		const filters = { metric_name: "http.server.duration", metric_type: "histogram" }
		const timeseries = await harness.request("POST", "/v2/metrics/timeseries", key.secret, {
			...allowedWindow(),
			aggregation: "avg",
			filters,
		})
		expect(timeseries.body.series[0].points[0].value).toBe(42)
		const breakdown = await harness.request("POST", "/v2/metrics/breakdown", key.secret, {
			...allowedWindow(),
			aggregation: "avg",
			group_by: "service",
			filters,
		})
		expect(breakdown.body.data[0].value).toBe(42)
		await harness.dispose()
	})

	it("applies bounded ClickHouse settings to log body searches", async () => {
		let observedOptions: Parameters<WarehouseQueryServiceApi["compiledQuery"]>[2]
		const observingWarehouse = warehouseStubWith({
			compiledQuery: (tenant, compiled, options) => {
				observedOptions = options
				return stubRows(tenant, compiled, options)
			},
		})
		const harness = makeHarness(observingWarehouse)
		const key = await harness.bootstrapKey(["logs:read"])
		const response = await harness.request("POST", "/v2/logs/search", key.secret, {
			start_time: START,
			end_time: END,
			filters: { body_search: "checkout failed" },
		})
		expect(response.status).toBe(200)
		expect(observedOptions?.settings).toMatchObject({ maxBlockSize: 512 })
		await harness.dispose()
	})

	it("lists the organization's deployment environments", async () => {
		const observedSql: string[] = []
		const observingWarehouse = warehouseStubWith({
			compiledQuery: (tenant, compiled, options) => {
				observedSql.push(compiledQueryOf(compiled).sql)
				return stubRows(tenant, compiled, options)
			},
		})
		const harness = makeHarness(observingWarehouse)
		const key = await harness.bootstrapKey(["environments:read"])

		const environments = await harness.request(
			"GET",
			`/v2/environments?start_time=${START}&end_time=${END}`,
			key.secret,
		)
		expect(environments.status).toBe(200)
		expect(environments.body).toEqual({
			object: "list",
			data: [
				{ object: "environment", name: "production" },
				{ object: "environment", name: "staging" },
			],
			// Always the whole list — a cursor here would never be non-null.
			has_more: false,
			next_cursor: null,
		})
		// The blank environment is excluded in SQL, not filtered afterwards: the
		// DSL reads `''` as "no filter", so offering it would hand the caller back
		// every environment under a label claiming otherwise.
		expect(observedSql[0]).toContain("!= ''")
		await harness.dispose()
	})

	it("fences the environments listing behind its own scope family", async () => {
		const harness = makeHarness()
		const key = await harness.bootstrapKey(["services:read"])
		const environments = await harness.request(
			"GET",
			`/v2/environments?start_time=${START}&end_time=${END}`,
			key.secret,
		)
		expect(environments.status).toBe(403)
		expect(environments.body.error.message).toContain("environments:read")
		await harness.dispose()
	})

	it("sanitizes warehouse failures without collapsing them to a 503", async () => {
		const failure = new WarehouseQueryError({
			message: "SECRET_CLICKHOUSE_DIAGNOSTIC",
			pipeName: "traceSummaries",
		})
		const harness = makeHarness(
			warehouseStubWith({
				compiledQuery: () => Effect.fail(failure),
			}),
		)
		const key = await harness.bootstrapKey(["traces:read"])
		const response = await harness.request("POST", "/v2/traces/search", key.secret, {
			start_time: START,
			end_time: END,
		})
		// A generic query fault is a 502 with a stable per-tag code (503 is
		// reserved for genuinely retryable outages) — and the raw ClickHouse
		// diagnostic must never cross the public API boundary.
		expect(response.status).toBe(502)
		expect(response.body.error.code).toBe("warehouse_query_failed")
		expect(JSON.stringify(response.body)).not.toContain("SECRET_CLICKHOUSE_DIAGNOSTIC")
		await harness.dispose()
	})
})

interface CachedDirectCall {
	readonly route: string
	readonly payload: unknown
	readonly policy: unknown
}

/** The query engine stub, recording which dashboard cache entry each read went through. */
const recordingQueryEngine = (calls: CachedDirectCall[]): QueryEngineServiceApi => ({
	...queryEngineStub,
	cachedDirect: (_tenant, route, payload, effect, policy) => {
		calls.push({ route, payload, policy })
		return effect
	},
})

/** A row the stub cannot decode fails the way the real service reports a bad result. */
const asWarehouseFailure = (error: { readonly message: string }) =>
	new WarehouseQueryError({ message: error.message, pipeName: "stub" })

const observingWarehouse = (
	observedSql: string[],
	rows: (sql: string) => ReadonlyArray<Record<string, unknown>> = rowsForSql,
): WarehouseQueryServiceApi =>
	warehouseStubWith({
		compiledQuery: (_tenant, compiled) => {
			const sql = compiledQueryOf(compiled).sql
			observedSql.push(sql)
			return compiledQueryOf(compiled).decodeRows(rows(sql)).pipe(Effect.mapError(asWarehouseFailure))
		},
		compiledQueryFirst: (_tenant, compiled) => {
			const sql = compiledQueryOf(compiled).sql
			observedSql.push(sql)
			return compiledQueryOf(compiled)
				.decodeRows(rows(sql))
				.pipe(
					Effect.mapBoth({
						onFailure: asWarehouseFailure,
						onSuccess: (decoded) => Option.fromNullishOr(decoded[0]),
					}),
				)
		},
	})

const snapshotRows = (sql: string) =>
	Str.includes("AS requestCount")(sql)
		? [
				{
					serviceName: "api",
					environment: "production",
					requestCount: "7200",
					errorCount: "72",
					p95LatencyMs: "120",
				},
				{
					serviceName: "worker",
					environment: "",
					requestCount: "0",
					errorCount: "0",
					p95LatencyMs: "0",
				},
			]
		: rowsForSql(sql)

describe("v2 reads shared with the dashboard", () => {
	it("returns spans 90 minutes after the root, cached under the dashboard's key", async () => {
		const observedSql: string[] = []
		const calls: CachedDirectCall[] = []
		const lateSpan = {
			...hierarchyRow,
			spanId: "1123456789abcdef",
			parentSpanId: SPAN_ID,
			startTime: "2026-07-15 13:30:00.000",
		}
		const probed = (sql: string) => {
			if (Str.includes("AS relationship")(sql)) return [hierarchyRow, lateSpan]
			return Str.includes("FROM trace_index")(sql) && !readsTraceSpans(sql)
				? [
						{
							traceId: TRACE_ID,
							timestamp: "2026-07-15 12:00:00",
							endTimestamp: "2026-07-15 13:30:00",
						},
					]
				: rowsForSql(sql)
		}
		const harness = makeHarness(observingWarehouse(observedSql, probed), recordingQueryEngine(calls))
		const key = await harness.bootstrapKey(["traces:read"])

		const trace = await harness.request("GET", `/v2/traces/${TRACE_ID}`, key.secret)
		expect(trace.status, JSON.stringify(trace.body)).toBe(200)
		expect(trace.body.truncated).toBe(false)
		expect(trace.body.spans.map((span: { id: string }) => span.id)).toEqual([SPAN_ID, "1123456789abcdef"])
		expect(Arr.map(calls, ({ route, payload }) => ({ route, payload }))).toEqual([
			{ route: "spanHierarchy", payload: { traceId: TRACE_ID } },
		])
		// An hour before the first span and an hour after the last, not an hour around the root.
		const hierarchySql = Option.getOrUndefined(
			Arr.findFirst(observedSql, (sql) => readsTraceSpans(sql) && Str.includes("AS relationship")(sql)),
		)
		expect(hierarchySql).toContain("'2026-07-15 11:00:00'")
		expect(hierarchySql).toContain("'2026-07-15 14:30:00'")
		await harness.dispose()
	})

	it("reports a trace past the span cap as truncated, returning the cap", async () => {
		const many = (sql: string) =>
			readsTraceSpans(sql) && Str.includes("AS relationship")(sql)
				? Array.from({ length: 5001 }, (_, index) => ({
						...hierarchyRow,
						spanId: Str.padStart(16, "0")(index.toString(16)),
					}))
				: rowsForSql(sql)
		const harness = makeHarness(observingWarehouse([], many))
		const key = await harness.bootstrapKey(["traces:read"])
		const trace = await harness.request("GET", `/v2/traces/${TRACE_ID}`, key.secret)
		expect(trace.status).toBe(200)
		expect(trace.body.truncated).toBe(true)
		expect(trace.body.span_count).toBe(5000)
		await harness.dispose()
	})

	it("reads overview operations from the dashboard's 30s Operations entry", async () => {
		const calls: CachedDirectCall[] = []
		const harness = makeHarness(warehouseStub, recordingQueryEngine(calls))
		const key = await harness.bootstrapKey(["services:read"])
		const response = await harness.request(
			"GET",
			`/v2/services/api/overview?${windowQuery}&deployment_environment=production`,
			key.secret,
		)
		expect(response.status, JSON.stringify(response.body)).toBe(200)
		expect(response.body.operations.map((operation: { name: string }) => operation.name)).toEqual([
			"GET /checkout",
		])
		// The payload the dashboard's service page sends for the same window.
		expect(
			Option.getOrUndefined(Arr.findFirst(calls, (call) => call.route === "serviceOperations")),
		).toEqual({
			route: "serviceOperations",
			payload: {
				serviceName: "api",
				startTime: "2026-07-15 12:00:00",
				endTime: "2026-07-15 13:00:00",
				environments: ["production"],
				bucketSeconds: 60,
				limit: 25,
			},
			policy: 30,
		})
		await harness.dispose()
	})

	it("keeps overview operations when only their sparkline read fails", async () => {
		const sparklineFails = (sql: string) => {
			if (Str.includes("service_operations_minutely")(sql) && Str.includes("AS bucket")(sql)) {
				return [{ bucket: "not a timestamp", spanName: "GET /checkout", count: "8" }]
			}
			return rowsForSql(sql)
		}
		const harness = makeHarness(observingWarehouse([], sparklineFails))
		const key = await harness.bootstrapKey(["services:read"])
		const response = await harness.request("GET", `/v2/services/api/overview?${windowQuery}`, key.secret)
		expect(response.status, JSON.stringify(response.body)).toBe(200)
		expect(response.body.operations.map((operation: { name: string }) => operation.name)).toEqual([
			"GET /checkout",
		])
		await harness.dispose()
	})

	it("reads service baselines through the dashboard's baseline definition", async () => {
		const calls: CachedDirectCall[] = []
		const harness = makeHarness(warehouseStub, recordingQueryEngine(calls))
		const key = await harness.bootstrapKey(["services:read"])
		const response = await harness.request("GET", `/v2/services?${windowQuery}`, key.secret)
		expect(response.status).toBe(200)
		expect(response.body.data[0].baseline_p95_latency_ms).toBe(35)
		expect(
			Option.getOrUndefined(Arr.findFirst(calls, (call) => call.route === "serviceHealthBaseline"))
				?.payload,
		).toMatchObject({
			definition: "serviceHealthBaseline",
			input: { startTime: "2026-07-08 12:00:00", endTime: "2026-07-15 12:00:00" },
		})
		await harness.dispose()
	})

	it("returns both health windows from the overview's snapshot read", async () => {
		const calls: CachedDirectCall[] = []
		const harness = makeHarness(observingWarehouse([], snapshotRows), recordingQueryEngine(calls))
		const key = await harness.bootstrapKey(["services:read"])
		const response = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: START,
			end_time: END,
			deployment_environment: "production",
			previous_start_time: "2026-07-15T11:00:00.000Z",
			previous_end_time: START,
		})
		expect(response.status, JSON.stringify(response.body)).toBe(200)
		const services = [
			{
				object: "service_health.service",
				service_name: "api",
				deployment_environment: "production",
				request_count: 7200,
				error_count: 72,
				error_rate: 0.01,
				p95_latency_ms: 120,
				throughput: 2,
			},
			{
				object: "service_health.service",
				service_name: "worker",
				deployment_environment: null,
				request_count: 0,
				error_count: 0,
				error_rate: 0,
				p95_latency_ms: 0,
				throughput: 0,
			},
		]
		// Only the current window carries the baseline: the busiest namespace's for that pair.
		const [api, worker] = services
		expect(response.body).toEqual({
			object: "service_health",
			start_time: START,
			end_time: END,
			services: [
				{ ...api, baseline_p95_latency_ms: 35, baseline_span_count: 5000 },
				{ ...worker, baseline_p95_latency_ms: null, baseline_span_count: null },
			],
			previous: { start_time: "2026-07-15T11:00:00.000Z", end_time: START, services },
		})
		// The dashboard's baseline read: the 7 days before the window's hour.
		expect(
			Option.getOrUndefined(Arr.findFirst(calls, (call) => call.route === "serviceHealthBaseline"))
				?.payload,
		).toMatchObject({
			definition: "serviceHealthBaseline",
			input: {
				startTime: "2026-07-08 12:00:00",
				endTime: "2026-07-15 12:00:00",
				environments: ["production"],
			},
		})
		expect(
			Arr.map(
				Arr.filter(calls, (call) => call.route === "serviceHealthSnapshot"),
				(call) => call.payload,
			),
		).toMatchObject([
			{
				definition: "serviceHealthSnapshot",
				input: {
					startTime: "2026-07-15 12:00:00",
					endTime: "2026-07-15 13:00:00",
					environments: ["production"],
				},
			},
			{
				definition: "serviceHealthSnapshot",
				input: {
					startTime: "2026-07-15 11:00:00",
					endTime: "2026-07-15 12:00:00",
					environments: ["production"],
				},
			},
		])
		await harness.dispose()
	})

	it("widens health windows to whole hours and never reads an hour twice", async () => {
		const calls: CachedDirectCall[] = []
		const harness = makeHarness(observingWarehouse([], snapshotRows), recordingQueryEngine(calls))
		const key = await harness.bootstrapKey(["services:read"])
		const response = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: "2026-07-15T12:30:00.000Z",
			end_time: "2026-07-15T13:30:00.000Z",
			previous_start_time: "2026-07-15T11:30:00.000Z",
			previous_end_time: "2026-07-15T12:30:00.000Z",
		})
		expect(response.status, JSON.stringify(response.body)).toBe(200)
		// Hours 12 and 13 were read, so 7200 requests are one a second.
		expect(response.body).toMatchObject({
			start_time: "2026-07-15T12:00:00.000Z",
			end_time: "2026-07-15T14:00:00.000Z",
			previous: { start_time: "2026-07-15T11:00:00.000Z", end_time: "2026-07-15T12:00:00.000Z" },
		})
		expect(response.body.services[0].throughput).toBe(1)
		expect(response.body.previous.services[0].throughput).toBe(2)
		expect(
			Arr.map(
				Arr.filter(calls, (call) => call.route === "serviceHealthSnapshot"),
				(call) => call.payload,
			),
		).toMatchObject([
			{ input: { startTime: "2026-07-15 12:30:00", endTime: "2026-07-15 13:30:00" } },
			{ input: { startTime: "2026-07-15 11:00:00", endTime: "2026-07-15 12:00:00" } },
		])
		await harness.dispose()
	})

	it("returns an empty comparison when it falls inside the current window's first hour", async () => {
		const calls: CachedDirectCall[] = []
		const harness = makeHarness(observingWarehouse([], snapshotRows), recordingQueryEngine(calls))
		const key = await harness.bootstrapKey(["services:read"])
		const response = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: "2026-07-15T12:40:00.000Z",
			end_time: "2026-07-15T12:50:00.000Z",
			previous_start_time: "2026-07-15T12:30:00.000Z",
			previous_end_time: "2026-07-15T12:40:00.000Z",
		})
		expect(response.status).toBe(200)
		expect(response.body.previous).toEqual({
			start_time: "2026-07-15T12:00:00.000Z",
			end_time: "2026-07-15T12:00:00.000Z",
			services: [],
		})
		expect(Arr.filter(calls, (call) => call.route === "serviceHealthSnapshot")).toHaveLength(1)
		await harness.dispose()
	})

	it("returns the current window when only the comparison read fails", async () => {
		// Rows that do not decode fail the read the way a warehouse error would.
		const previousFails = (sql: string) =>
			Str.includes("AS requestCount")(sql) && Str.includes("2026-07-15 11:00:00")(sql)
				? [{ unexpected: true }]
				: snapshotRows(sql)
		const harness = makeHarness(observingWarehouse([], previousFails))
		const key = await harness.bootstrapKey(["services:read"])
		const response = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: START,
			end_time: END,
			previous_start_time: "2026-07-15T11:00:00.000Z",
			previous_end_time: START,
		})
		expect(response.status, JSON.stringify(response.body)).toBe(200)
		expect(response.body.previous).toBeNull()
		expect(response.body.services.map((entry: { service_name: string }) => entry.service_name)).toEqual([
			"api",
			"worker",
		])
		await harness.dispose()
	})

	it("omits the comparison window unless both of its bounds are sent", async () => {
		const harness = makeHarness(observingWarehouse([], snapshotRows))
		const key = await harness.bootstrapKey(["services:read"])
		const single = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: START,
			end_time: END,
		})
		expect(single.status).toBe(200)
		expect(single.body.previous).toBeNull()

		const halfPair = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: START,
			end_time: END,
			previous_start_time: "2026-07-15T11:00:00.000Z",
		})
		expect(halfPair.status).toBe(400)

		const inverted = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: START,
			end_time: END,
			previous_start_time: START,
			previous_end_time: "2026-07-15T11:00:00.000Z",
		})
		expect(inverted.status).toBe(400)
		expect(inverted.body.error.param).toBe("previous_end_time")

		const afterCurrent = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: "2026-07-15T06:00:00.000Z",
			end_time: "2026-07-15T09:00:00.000Z",
			previous_start_time: "2026-07-15T09:00:00.000Z",
			previous_end_time: "2026-07-15T12:00:00.000Z",
		})
		expect(afterCurrent.status).toBe(400)
		expect(afterCurrent.body.error.param).toBe("previous_end_time")

		// Within one second, so only the request's own precision can tell them apart.
		const subSecond = await harness.request("POST", "/v2/services/health", key.secret, {
			start_time: "2026-07-15T12:00:00.100Z",
			end_time: END,
			previous_start_time: "2026-07-15T11:00:00.000Z",
			previous_end_time: "2026-07-15T12:00:00.900Z",
		})
		expect(subSecond.status).toBe(400)
		await harness.dispose()
	})

	it("serves the health read to a services:read key and refuses one without it", async () => {
		const harness = makeHarness(observingWarehouse([], snapshotRows))
		const traces = await harness.bootstrapKey(["traces:read"])
		const refused = await harness.request("POST", "/v2/services/health", traces.secret, {
			start_time: START,
			end_time: END,
		})
		expect(refused.status).toBe(403)
		await harness.dispose()
	})
})

describe("v2 replay migration parity", () => {
	it("narrows a session search to one group by its exact id", async () => {
		const observedSql: string[] = []
		const harness = makeHarness(
			warehouseStubWith({
				compiledQuery: (tenant, compiled, options) => {
					observedSql.push(compiledQueryOf(compiled).sql)
					return stubRows(tenant, compiled, options)
				},
			}),
		)
		try {
			const key = await harness.bootstrapKey(["session_replays:read"])
			const search = await harness.request("POST", "/v2/session_replays/search", key.secret, {
				...allowedWindow(),
				group_id: "org_acme_1",
			})
			expect(search.status).toBe(200)
			const replaysSql = Option.getOrUndefined(
				Arr.findFirst(observedSql, (sql) => Str.includes("FROM session_replays")(sql)),
			)
			expect(replaysSql).toContain("GroupId = 'org_acme_1'")
		} finally {
			await harness.dispose()
		}
	})

	it("preserves attribution, recording state, detail traits and custom-event properties over HTTP", async () => {
		const replay = {
			sessionId: "session-browser-123",
			startTime: "2026-07-15 12:00:00",
			endTime: null,
			durationMs: 60_000,
			status: "active",
			userId: "",
			userName: "",
			userEmail: "",
			groupId: "team",
			groupName: "Team",
			visitorId: "visitor-shared",
			utmSource: "newsletter",
			entryPath: "/pricing",
			urlInitial: "https://app.example.com/home",
			browserName: "Chrome",
			osName: "Linux",
			deviceType: "desktop",
			country: "DE",
			serviceName: "web",
			pageViews: 2,
			clickCount: 3,
			errorCount: 0,
			traceCount: 1,
			recorded: "",
			quality: "engaged",
			version: 1,
			userAgent: "test",
			traceIds: [TRACE_ID],
			resourceAttributes: "{}",
			visitorIsNew: 1,
			userTraits: '{"plan":"pro"}',
			referrer: "https://example.com/article",
			referrerHost: "example.com",
			utmMedium: "email",
			utmCampaign: "launch",
			utmTerm: "trial",
			utmContent: "cta",
			host: "app.example.com",
			exitPath: "/home",
			language: "de",
			lastActivityAt: "2026-07-15 12:00:45",
		}
		const event = {
			timestamp: "2026-07-15 12:00:10",
			seq: 1,
			type: "custom",
			url: replay.urlInitial,
			traceId: "",
			level: "",
			message: "signup",
			targetSelector: "",
			targetText: "",
			netMethod: "",
			netUrl: "",
			netStatus: 0,
			netDurationMs: 0,
			errorStack: "",
			attributes: '{"plan":"pro","source":"pricing"}',
		}
		const warehouse = makeWarehouseServiceStub({
			compiledQuery: (_tenant, compiled, options) => {
				const rows =
					options?.context === "v2SessionTranscript"
						? [event]
						: [
								replay,
								{ ...replay, sessionId: "unrecorded", recorded: "false" },
								{ ...replay, sessionId: "recorded", recorded: "true" },
							]
				return compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie)
			},
			compiledQueryFirst: (_tenant, compiled, options) =>
				compiledQueryOf(compiled)
					.decodeRows(options?.context === "v2GetReplayActivity" ? [] : [replay])
					.pipe(
						Effect.orDie,
						Effect.map((rows) => Arr.head(rows)),
					),
		})
		const harness = makeHarness(warehouse)
		try {
			const key = await harness.bootstrapKey(["session_replays:read"])
			const search = await harness.request(
				"POST",
				"/v2/session_replays/search",
				key.secret,
				allowedWindow(),
			)
			expect(search.status).toBe(200)
			expect(search.body.data.map((row: { recorded: boolean | null }) => row.recorded)).toEqual([
				null,
				false,
				true,
			])
			// Anonymous, first visit: the quality tier plus `new_visitor`, no `signed_in`.
			expect(search.body.data[0].tags).toEqual(["engaged", "new_visitor"])
			expect(search.body.data[0]).toMatchObject({
				visitor_id: "visitor-shared",
				utm_source: "newsletter",
				entry_path: "/pricing",
				user_id: null,
			})
			const id = search.body.data[0].id
			expect(id).toMatch(/^srep_/)
			const detail = await harness.request("GET", `/v2/session_replays/${id}`, key.secret)
			expect(detail.status).toBe(200)
			expect(detail.body).toMatchObject({
				visitor_id: "visitor-shared",
				visitor_is_new: true,
				user_traits: replay.userTraits,
				referrer: replay.referrer,
				referrer_host: replay.referrerHost,
				utm_source: "newsletter",
				utm_medium: "email",
				utm_campaign: "launch",
				utm_term: "trial",
				utm_content: "cta",
				host: replay.host,
				entry_path: "/pricing",
				exit_path: "/home",
				language: "de",
				last_activity_at: "2026-07-15T12:00:45.000Z",
				active_time_ms: null,
				idle_time_ms: null,
			})
			const transcript = await harness.request(
				"GET",
				`/v2/session_replays/${id}/transcript`,
				key.secret,
			)
			expect(transcript.status).toBe(200)
			expect(transcript.body.data[0]).toMatchObject({ type: "custom", attributes: event.attributes })
		} finally {
			await harness.dispose()
		}
	})

	it("paginates replay event chunks from the index before byte-budget checks and R2 hydration", async () => {
		const gzip = async (text: string) => {
			const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))
			return new Uint8Array(await new Response(stream).arrayBuffer())
		}
		const sessionId = Schema.decodeSync(SessionId)("sess_pagination_test")
		const publicSessionId = Schema.encodeSync(SessionReplayPublicId)(sessionId)
		const chunkRow = (chunkSeq: number, byteSize: number) => ({
			chunkSeq,
			timestamp: "2026-07-15 12:00:00.000",
			durationMs: 1_000,
			eventCount: 1,
			byteSize,
			events: "",
			isCheckpoint: chunkSeq === 0 ? 1 : 0,
			retentionDays: 30,
		})
		// Three index rows for `limit=2`: page has chunks 0 + 1 (total 6_000_000 bytes, within budget),
		// lookahead chunk 2 adds 2_000_000 bytes (would exceed 6 MB if checked before slicing).
		const rows = [chunkRow(0, 3_000_000), chunkRow(1, 3_000_000), chunkRow(2, 2_000_000)]
		const fetchedKeys: string[] = []
		const chunk0Payload = '[{"type":2,"timestamp":1}]'
		const objects = new Map<string, Uint8Array>([
			// Chunk 1 is intentionally absent from R2; chunk 2 must never be fetched on page 1.
			[replayObjectKey(30, ORG, sessionId, 0), await gzip(chunk0Payload)],
			[replayObjectKey(30, ORG, sessionId, 2), await gzip('[{"type":3,"timestamp":2}]')],
		])
		const bucket: ObjectStore = {
			getBytes: (key) =>
				Effect.sync(() => {
					fetchedKeys.push(key)
					return Option.fromNullishOr(objects.get(key))
				}),
		}
		const warehouse = makeWarehouseServiceStub({
			compiledQueryBounded: (_tenant, compiled) =>
				compiledQueryOf(compiled).decodeRows(rows).pipe(Effect.orDie),
		})
		const harness = makeHarness(warehouse, queryEngineStub, bucket)
		try {
			const key = await harness.bootstrapKey(["session_replays:read"])
			const response = await harness.request(
				"GET",
				`/v2/session_replays/${publicSessionId}/events?limit=2`,
				key.secret,
			)
			// Must NOT 413 from lookahead chunk 2, and missing chunk 1 must NOT erase has_more.
			expect(response.status).toBe(200)
			expect(response.body.has_more).toBe(true)
			expect(response.body.next_cursor).toBeTruthy()
			expect(response.body.data).toHaveLength(1)
			expect(response.body.data[0]).toMatchObject({ chunk_seq: 0, events: chunk0Payload })
			// Lookahead chunk 2 must not be hydrated.
			expect(fetchedKeys).not.toContain(replayObjectKey(30, ORG, sessionId, 2))
		} finally {
			await harness.dispose()
		}
	})
})

describe.skipIf(!clickhouseE2eEnabled)("v2 telemetry on ClickHouse", () => {
	const database = uniqueDatabase("telemetry_http")
	const fixture = telemetryWorkload(ORG)
	const bounds = { start_time: fixture.iso(0), end_time: fixture.iso(5) }
	beforeAll(async () => {
		await clickhouseExec(`CREATE DATABASE ${database}`)
		await applyRealMigrations(database)
		for (const sql of fixture.inserts) await clickhouseExec(sql, database)
	}, 180_000)
	afterAll(async () => {
		await clickhouseExec(`DROP DATABASE IF EXISTS ${database} SYNC`)
	}, 30_000)

	const testRead = (
		name: string,
		test: (harness: ReturnType<typeof makeHarness>, reads: () => number) => Promise<void>,
	) =>
		it(name, async () => {
			expect.hasAssertions()
			let reads = 0
			const compiledQuery = fakeCompiledQuery((_tenant, query) =>
				Effect.gen(function* () {
					reads++
					const sql = normalizeSqlForClickHouseClient(query.sql)
					const body = yield* Effect.promise(() => clickhouseExec(`${sql} FORMAT JSON`, database))
					return yield* query.decodeRows(JSON.parse(body).data)
				}).pipe(Effect.orDie),
			)
			const harness = makeHarness(
				makeWarehouseServiceStub({ compiledQuery, compiledQueryWithCapabilities: compiledQuery }),
				"engine",
			)
			try {
				await test(
					{
						...harness,
						request: (method, path, token, body) => {
							const request = () => harness.request(method, path, token, body)
							return path === "/v2/dashboards" ? request() : timeTelemetryRead(path, request)
						},
					},
					() => reads,
				)
			} finally {
				await harness.dispose()
			}
		})

	testRead(
		"groups logs, changes filters and serves a repeat without another read",
		async (harness, reads) => {
			const key = await harness.bootstrapKey(["logs:read"])
			const logs = (filters = {}) =>
				harness.request("POST", "/v2/logs/breakdown", key.secret, {
					...bounds,
					aggregation: "count",
					group_by: "service",
					filters,
				})
			const all = await logs()
			expect(all.status).toBe(200)
			expect(all.body.data).toEqual([
				{ name: "api", value: 2 },
				{ name: "worker", value: 1 },
			])
			expect(reads()).toBe(1)
			expect((await logs()).body.data).toEqual(all.body.data)
			expect(reads()).toBe(1)
			expect((await logs({ service_name: "api", minimum_severity: 17 })).body.data).toEqual([
				{ name: "api", value: 1 },
			])
			expect(reads()).toBe(2)
		},
	)

	testRead("paginates log body matches without a second count query", async (harness, reads) => {
		const key = await harness.bootstrapKey(["logs:read"])
		const page = (cursor?: string) =>
			harness.request("POST", "/v2/logs/search", key.secret, {
				...bounds,
				filters: { service_name: "api", body_search: "checkout" },
				limit: 1,
				cursor,
			})
		const first = await page()
		expect(first.body.data).toMatchObject([{ body: "checkout retry" }])
		expect(first.body.next_cursor).toBeTruthy()
		const second = await page(first.body.next_cursor)
		expect(second.body.data).toMatchObject([{ body: "checkout timeout" }])
		expect(second.body.next_cursor).toBeNull()
		expect(reads()).toBe(2)
	})

	testRead("filters error spans and groups by a span attribute", async (harness, reads) => {
		const key = await harness.bootstrapKey(["traces:read"])
		const traces = await harness.request("POST", "/v2/traces/breakdown", key.secret, {
			...bounds,
			aggregation: "count",
			group_by: "attribute",
			group_by_attribute_key: "http.route",
			filters: { has_error: true },
		})
		expect(traces.body.data).toEqual([{ name: "/orders", value: 1 }])
		expect(reads()).toBe(1)
	})

	testRead("returns sparse per-service exponential histogram percentiles", async (harness, reads) => {
		const key = await harness.bootstrapKey(["metrics:read"])
		const metrics = await harness.request("POST", "/v2/metrics/timeseries", key.secret, {
			...bounds,
			aggregation: "p95",
			group_by: "service",
			bucket_seconds: 60,
			filters: { metric_name: fixture.metric, metric_type: "exponential_histogram" },
		})
		expect(metrics.body.series).toEqual([
			{
				group: "api",
				points: [
					{ timestamp: fixture.iso(0), value: 16 },
					{ timestamp: fixture.iso(1), value: 64 },
				],
			},
		])
		expect(reads()).toBe(1)
	})

	testRead(
		"renders a mixed dashboard batch without querying denied or missing tiles",
		async (harness, reads) => {
			const writer = await harness.bootstrapKey(["dashboards:write"])
			const reader = await harness.bootstrapKey(["dashboards:read", "logs:read"])
			const created = await harness.request("POST", "/v2/dashboards", writer.secret, {
				name: "Checkout",
				variables: [
					{
						name: "service",
						type: "custom",
						options: [{ value: "api" }, { value: "worker" }],
						default_value: "api",
					},
				],
				widgets: Arr.map(["logs", "traces"], (source, i) => ({
					id: source,
					visualization: "chart",
					display: {},
					layout: { x: i * 6, y: 0, w: 6, h: 4 },
					data_source: {
						kind: "query",
						result_shape: "timeseries",
						queries: [
							{
								id: "a",
								name: "A",
								aggregation: "count",
								data_source: source,
								where_clause: "service.name = '$service'",
							},
						],
					},
				})),
			})
			expect(created.status).toBe(200)
			const render = (service: string) =>
				harness.request("POST", `/v2/dashboards/${created.body.id}/widget_data`, reader.secret, {
					time_range: { type: "absolute", ...bounds },
					variable_values: { service },
					requests: [
						{ widget_id: "traces" },
						{ widget_id: "logs", max_data_points: 5 },
						{ widget_id: "missing" },
					],
				})
			const batch = await render("api")
			expect(batch.body.results).toMatchObject([
				{ widget_id: "traces", ok: false, reason: "unsupported" },
				{
					widget_id: "logs",
					ok: true,
					data: { data: Arr.map([2, 0, 0, 0, 0], (A, i) => ({ bucket: fixture.iso(i), A })) },
				},
				{ widget_id: "missing", ok: false, reason: "not_found" },
			])
			expect(reads()).toBe(1)
			const switched = await render("worker")
			expect(switched.body.results[1].data.data).toEqual(
				Arr.map([0, 1, 0, 0, 0], (A, i) => ({ bucket: fixture.iso(i), A })),
			)
			expect(reads()).toBe(2)
		},
	)
})
