import { describe, it } from "@effect/vitest"
import { strict as assert } from "node:assert"
import { Cause, Effect, Exit, Layer, Option, Schema, Tracer, Array as Arr, String as Str } from "effect"
import {
	FetchHttpClient,
	HttpClient,
	HttpClientError,
	type HttpClientRequest,
	HttpClientResponse,
} from "effect/http"
import { CliNotFoundError, LocalServerUnreachableError, ReadOnlyQueryError } from "../lib/errors"
import { assertKnownService } from "../commands/services"
import { Mode } from "./mode"
import { metricSeries, mineLogPatterns, rawQuery, searchTraces, serviceMap } from "./operations"
import { WarehouseExecutorFromMode } from "./warehouse"

const RANGE = { startTime: "2026-08-15 12:00:00", endTime: "2026-08-15 13:00:00" }

// A trace search with no filter flag given.
const NO_TRACE_FILTERS = {
	range: RANGE,
	service: Option.none(),
	spanName: Option.none(),
	hasError: false,
	minDurationMs: Option.none(),
	maxDurationMs: Option.none(),
	httpMethod: Option.none(),
	environment: Option.none(),
	limit: 20,
	offset: 0,
}

const makeRecordingTracer = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	return { spans, tracer }
}

describe("rawQuery instrumentation", () => {
	it.effect("emits the canonical chDB Client span", () =>
		Effect.gen(function* () {
			// SAFETY: this focused fetch stub returns the only response shape exercised by the query.
			const request = (async () =>
				new Response(JSON.stringify([{ value: 1 }]), {
					status: 200,
					headers: { "content-type": "application/json" },
				})) as unknown as typeof fetch
			const { spans, tracer } = makeRecordingTracer()
			const modeLayer = Layer.succeed(Mode, {
				resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
			})
			const httpLayer = FetchHttpClient.layer.pipe(
				Layer.provide(Layer.succeed(FetchHttpClient.Fetch, request)),
			)

			const { rows } = yield* rawQuery({ sql: "SELECT 1", range: RANGE }).pipe(
				Effect.provide(Layer.merge(modeLayer, httpLayer)),
				Effect.withTracer(tracer),
			)

			assert.deepStrictEqual(rows, [{ value: 1 }])
			const found = Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseExecutor.rawQuery")
			assert.ok(Option.isSome(found))
			const span = found.value
			assert.strictEqual(span.kind, "client")
			assert.strictEqual(span.attributes.get("db.system.name"), "clickhouse")
			assert.strictEqual(span.attributes.get("peer.service"), "chdb")
			assert.strictEqual(span.attributes.get("query.context"), "cli.rawQuery")
			assert.strictEqual(span.attributes.get("result.rowCount"), 1)
			assert.strictEqual(typeof span.attributes.get("db.duration_ms"), "number")
		}),
	)

	it.effect("keeps the Client span Ok when the user's SQL does not parse", () =>
		Effect.gen(function* () {
			// SAFETY: this focused fetch stub returns the only response shape exercised by the query.
			const request = (async () =>
				new Response("Code: 62. DB::Exception: Syntax error: failed at position 8. (SYNTAX_ERROR)", {
					status: 400,
				})) as unknown as typeof fetch
			const { spans, tracer } = makeRecordingTracer()
			const modeLayer = Layer.succeed(Mode, {
				resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
			})
			const httpLayer = FetchHttpClient.layer.pipe(
				Layer.provide(Layer.succeed(FetchHttpClient.Fetch, request)),
			)

			const error = yield* Effect.flip(
				rawQuery({ sql: "SELECT FROM", range: RANGE }).pipe(
					Effect.provide(Layer.merge(modeLayer, httpLayer)),
					Effect.withTracer(tracer),
				),
			)

			assert.strictEqual(error._tag, "@maple/http/errors/WarehouseInvalidSqlError")
			const found = Arr.findFirst(spans, (candidate) => candidate.name === "WarehouseExecutor.rawQuery")
			assert.ok(Option.isSome(found))
			const status = found.value.status
			assert.strictEqual(status._tag, "Ended")
			assert.ok(status._tag === "Ended" && Exit.isSuccess(status.exit))
			assert.strictEqual(found.value.attributes.get("error.type"), "SYNTAX_ERROR")
		}),
	)

	it.effect("rejects SQL that fails validation without opening a failing span", () =>
		Effect.gen(function* () {
			const { spans, tracer } = makeRecordingTracer()
			const modeLayer = Layer.succeed(Mode, {
				resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
			})

			const error = yield* Effect.flip(
				rawQuery({
					sql: "SELECT count() FROM traces WHERE $__timeFilter(Timestamp)",
					range: RANGE,
				}).pipe(
					Effect.provide(Layer.merge(modeLayer, FetchHttpClient.layer)),
					Effect.withTracer(tracer),
				),
			)

			assert.strictEqual(error._tag, "@maple/cli/UsageError")
			const failed = Arr.filter(
				spans,
				(span) => span.status._tag === "Ended" && Exit.isFailure(span.status.exit),
			)
			assert.deepStrictEqual(
				Arr.map(failed, (span) => span.name),
				[],
			)
		}),
	)
})

describe("rawQuery failures", () => {
	const modeLayer = Layer.succeed(Mode, {
		resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
	})
	const run = (
		respond: (
			request: HttpClientRequest.HttpClientRequest,
		) => Effect.Effect<Response, HttpClientError.HttpClientError>,
	) =>
		Effect.runPromise(
			Effect.flip(rawQuery({ sql: "CREATE TABLE t (a Int8) ENGINE = Memory", range: RANGE })).pipe(
				Effect.provide(
					Layer.merge(
						modeLayer,
						Layer.succeed(
							HttpClient.HttpClient,
							HttpClient.make((request) =>
								Effect.map(respond(request), (response) =>
									HttpClientResponse.fromWeb(request, response),
								),
							),
						),
					),
				),
			),
		)

	// The server refuses writes; the user sees why, not a warehouse error.
	it("maps the read-only refusal to its reason and names the URL it could not reach", async () => {
		{
			const error = await run(() =>
				Effect.succeed(
					new Response("read-only query endpoint: CREATE is not allowed", { status: 400 }),
				),
			)
			assert.ok(Schema.is(ReadOnlyQueryError)(error))
			assert.equal(error.message, "maple query is read-only: CREATE is not allowed")
		}

		{
			const error = await run((request) =>
				Effect.fail(
					new HttpClientError.HttpClientError({
						reason: new HttpClientError.TransportError({
							request,
							description: "connection refused",
						}),
					}),
				),
			)
			assert.ok(Schema.is(LocalServerUnreachableError)(error))
			assert.match(error.message, /http:\/\/127\.0\.0\.1:4318/)
			assert.match(error.hint ?? "", /MAPLE_LOCAL_URL/)
		}
	})
})

describe("rawQuery macros", () => {
	const modeLayer = Layer.succeed(Mode, {
		resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
	})
	const sent = (sql: string) =>
		Effect.runPromise(
			Effect.gen(function* () {
				let body = ""
				yield* rawQuery({ sql, range: RANGE }).pipe(
					Effect.provide(
						Layer.merge(
							modeLayer,
							Layer.succeed(
								HttpClient.HttpClient,
								HttpClient.make((request) =>
									Effect.sync(() => {
										body =
											request.body._tag === "Uint8Array"
												? new TextDecoder().decode(request.body.body)
												: ""
										return HttpClientResponse.fromWeb(
											request,
											new Response("[]", { status: 200 }),
										)
									}),
								),
							),
						),
					),
				)
				return body
			}),
		)

	// The same SQL a workspace runs, so a query can move between the two modes unchanged.
	it("expands the workspace macros with the local tenant and the window", async () => {
		{
			const body = await sent(
				"SELECT count() FROM traces WHERE $__orgFilter AND $__timeFilter(Timestamp)",
			)
			assert.match(body, /OrgId = 'local'/)
			assert.match(body, /Timestamp >= toDateTime\('2026-08-15 12:00:00'\)/)
			assert.doesNotMatch(body, /\$__/)
		}
		{
			// leaves plain SQL exactly as written
			const body = await sent("SELECT 1")
			assert.match(body, /SELECT 1/)
			assert.doesNotMatch(body, /maple_raw_sql_limited/)
		}
	})
})

describe("assertKnownService", () => {
	const modeLayer = Layer.succeed(Mode, {
		resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
	})
	const overviewRow = (serviceName: string) => ({
		serviceName,
		serviceNamespace: "",
		environment: "production",
		throughput: 10,
		errorCount: 0,
		estimatedErrorCount: 0,
		spanCount: 10,
		p50LatencyMs: 1,
		p95LatencyMs: 2,
		p99LatencyMs: 3,
		estimatedSpanCount: 10,
		firstSeen: "2026-08-15 12:00:00",
		commits: [],
	})
	// A local server whose service list is one full page that never reaches
	// `checkout`, the way a busy workspace's capped overview does.
	const run = (presentSpans: number) =>
		Effect.runPromise(
			Effect.exit(assertKnownService("checkout", RANGE, "the last hour")).pipe(
				Effect.provide(
					WarehouseExecutorFromMode.pipe(
						Layer.provideMerge(
							Layer.merge(
								modeLayer,
								Layer.succeed(
									HttpClient.HttpClient,
									HttpClient.make((request) =>
										Effect.sync(() => {
											const body =
												request.body._tag === "Uint8Array"
													? new TextDecoder().decode(request.body.body)
													: ""
											const rows = Str.includes("throughput")(body)
												? [overviewRow("api"), overviewRow("worker")]
												: Str.includes("spanCount")(body)
													? [
															{
																spanCount: Str.includes("'checkout'")(body)
																	? presentSpans
																	: 0,
															},
														]
													: []
											return HttpClientResponse.fromWeb(
												request,
												new Response(JSON.stringify(rows), { status: 200 }),
											)
										}),
									),
								),
							),
						),
					),
				),
			),
		)

	it("accepts a service with telemetry that the capped service list leaves out", async () => {
		{
			const exit = await run(42)
			assert.ok(Exit.isSuccess(exit))
		}
		{
			// names the known services when the service has no telemetry
			const exit = await run(0)
			assert.ok(Exit.isFailure(exit))
			const error = Cause.findErrorOption(exit.cause)
			assert.ok(Option.isSome(error) && Schema.is(CliNotFoundError)(error.value))
			assert.strictEqual(error.value.message, "no telemetry for 'checkout' in the last hour")
			assert.match(error.value.hint ?? "", /known services: (api, worker|worker, api)/)
		}
	})
})

describe("serviceMap in local mode", () => {
	const EDGE = { callCount: 3, errorCount: 0, avgDurationMs: 10, maxDurationMs: 20, estimatedSpanCount: 3 }
	const STATS = { ...EDGE, p95DurationMs: 15 }

	/** Answers each query by the rollup it reads; records every SQL the server receives. */
	const run = (service: Option.Option<string>) =>
		Effect.gen(function* () {
			const sqls: Array<string> = []
			// SAFETY: this focused fetch stub returns the only response shape the queries read.
			const request = (async (_input: string | URL | Request, init?: RequestInit) => {
				const raw = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "{}"
				// SAFETY: the local executor always posts a `{ sql }` JSON body.
				const sql = (JSON.parse(raw) as { sql?: string }).sql ?? ""
				sqls.push(sql)
				const rows = Str.includes("service_map_db_edges_hourly")(sql)
					? [{ sourceService: "api", dbSystem: "postgresql", dbNamespace: "shop", ...STATS }]
					: Str.includes("service_external_edges_hourly")(sql)
						? [
								{
									sourceService: "api",
									targetType: "http",
									targetSystem: "",
									targetName: "api.stripe.com",
									...STATS,
								},
							]
						: [
								{ sourceService: "web", targetService: "api", ...EDGE },
								{ sourceService: "api", targetService: "billing", ...EDGE },
							]
				return new Response(JSON.stringify(rows), {
					status: 200,
					headers: { "content-type": "application/json" },
				})
			}) as unknown as typeof fetch
			const modeLayer = Layer.succeed(Mode, {
				resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
			})
			const httpLayer = FetchHttpClient.layer.pipe(
				Layer.provide(Layer.succeed(FetchHttpClient.Fetch, request)),
			)
			const result = yield* serviceMap({ range: RANGE, service, environment: Option.none() }).pipe(
				Effect.provide(
					WarehouseExecutorFromMode.pipe(Layer.provideMerge(Layer.merge(modeLayer, httpLayer))),
				),
			)
			return { result, sqls }
		})

	it.effect("lists databases org-wide and skips the per-service external query", () =>
		Effect.gen(function* () {
			{
				const { result, sqls } = yield* run(Option.none())
				assert.strictEqual(result.edges.length, 2)
				assert.deepStrictEqual(
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(result.databases), (databases) =>
							Arr.map(databases, (d) => `${d.sourceService} -> ${d.dbSystem}/${d.dbNamespace}`),
						),
					),
					["api -> postgresql/shop"],
				)
				assert.strictEqual(result.external, undefined)
				assert.ok(!Arr.some(sqls, (sql) => Str.includes("service_external_edges_hourly")(sql)))
			}
			{
				// scopes -s inside the query, both directions, with its databases and external calls
				const { result, sqls } = yield* run(Option.some("api"))
				// Filtering a capped org-wide list would drop a quiet service's inbound edges.
				const foundSql = Arr.findFirst(sqls, (sql) => Str.includes("service_map_edges_hourly")(sql))
				assert.ok(Option.isSome(foundSql))
				const edgesSql = foundSql.value
				assert.match(edgesSql, /SourceService = 'api' OR [\w.]*TargetService = 'api'/)
				assert.match(edgesSql, /p\.ServiceName = 'api' OR c\.ServiceName = 'api'/)
				assert.deepStrictEqual(
					Arr.map(result.edges, (e) => `${e.sourceService} -> ${e.targetService}`),
					["web -> api", "api -> billing"],
				)
				assert.strictEqual(result.databases?.length, 1)
				assert.deepStrictEqual(
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(result.external), (external) =>
							Arr.map(external, (e) => `${e.targetType} ${e.targetName}`),
						),
					),
					["http api.stripe.com"],
				)
			}
		}),
	)

	// Plain promise: `it.effect` hangs under `bun test` when `list_log_pattern_samples` forks a capability probe.
	it("passes deployment_env to list_log_pattern_samples when --env is set locally", async () => {
		await Effect.runPromise(
			Effect.gen(function* () {
				const sqls: Array<string> = []
				// SAFETY: focused fetch stub returning an empty log sample set.
				const request = (async (_url: string | URL | Request, init?: RequestInit) => {
					const raw = init?.body instanceof Uint8Array ? new TextDecoder().decode(init.body) : "{}"
					// SAFETY: the local executor always posts a `{ sql }` JSON body.
					const sql = (JSON.parse(raw) as { sql?: string }).sql ?? ""
					sqls.push(sql)
					return new Response(JSON.stringify([]), {
						status: 200,
						headers: { "content-type": "application/json" },
					})
				}) as unknown as typeof fetch
				const modeLayer = Layer.succeed(Mode, {
					resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
				})
				const httpLayer = FetchHttpClient.layer.pipe(
					Layer.provide(Layer.succeed(FetchHttpClient.Fetch, request)),
				)
				yield* mineLogPatterns({
					range: RANGE,
					service: Option.none(),
					severity: Option.none(),
					search: Option.none(),
					environment: Option.some("production"),
					limit: 20,
				}).pipe(
					Effect.provide(
						WarehouseExecutorFromMode.pipe(Layer.provideMerge(Layer.merge(modeLayer, httpLayer))),
					),
				)
				const logSql = Arr.findFirst(sqls, (sql) => Str.includes("FROM logs")(sql))
				assert.ok(Option.isSome(logSql))
				assert.ok(Str.includes("deployment.environment.name")(logSql.value))
				assert.ok(Str.includes("'production'")(logSql.value))
			}),
		)
	})
})

describe("searchTraces --attr routing", () => {
	const remoteModeLayer = Layer.succeed(Mode, {
		resolve: Effect.succeed({
			_tag: "remote" as const,
			apiUrl: "https://api.maple.test",
			token: "maple_ak_testtoken",
			orgId: undefined,
		}),
	})

	const makeMcpCapture = () => {
		const calls: Array<{ url: string; body: Record<string, unknown> }> = []
		// SAFETY: this focused fetch stub returns the only response shape read by search_traces.
		const request = (async (input: string | URL | Request, init?: RequestInit) => {
			const url = input instanceof Request ? input.url : String(input)
			const raw =
				init?.body instanceof Uint8Array
					? new TextDecoder().decode(init.body)
					: typeof init?.body === "string"
						? init.body
						: "{}"
			// SAFETY: the MCP client always posts a JSON-RPC object.
			const body = JSON.parse(raw) as Record<string, unknown>
			calls.push({ url, body })
			return new Response(
				JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					result: {
						content: [{ type: "text", text: "ok" }],
						structuredContent: {
							timeRange: { start: RANGE.startTime, end: RANGE.endTime },
							traces: [],
							filters: { rootOnly: false },
							spanLevel: true,
							pagination: { offset: 0, limit: 20, hasMore: false },
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			)
		}) as unknown as typeof fetch
		const httpLayer = FetchHttpClient.layer.pipe(
			Layer.provide(Layer.succeed(FetchHttpClient.Fetch, request)),
		)
		const layer = WarehouseExecutorFromMode.pipe(
			Layer.provideMerge(Layer.merge(remoteModeLayer, httpLayer)),
		)
		return { calls, layer }
	}

	it.effect("routes a single equals --attr filter to MCP search_traces with key and value", () =>
		Effect.gen(function* () {
			const { calls, layer } = makeMcpCapture()
			yield* searchTraces({
				...NO_TRACE_FILTERS,
				attributeFilters: [{ key: "error.type", value: "rate_limited", mode: "equals" }],
			}).pipe(Effect.provide(layer))

			assert.strictEqual(calls.length, 1)
			const [call] = calls
			assert.ok(call !== undefined)
			assert.strictEqual(call.url, "https://api.maple.test/mcp")
			assert.deepStrictEqual(call.body.params, {
				name: "search_traces",
				arguments: {
					start_time: RANGE.startTime,
					end_time: RANGE.endTime,
					attribute_key: "error.type",
					attribute_value: "rate_limited",
					limit: 20,
					offset: 0,
				},
			})
		}),
	)

	it.effect("routes a single exists --attr filter to MCP search_traces without attribute_value", () =>
		Effect.gen(function* () {
			const { calls, layer } = makeMcpCapture()
			yield* searchTraces({
				...NO_TRACE_FILTERS,
				attributeFilters: [{ key: "error.type", value: "", mode: "exists" }],
			}).pipe(Effect.provide(layer))

			assert.strictEqual(calls.length, 1)
			const [call] = calls
			assert.ok(call !== undefined)
			assert.strictEqual(call.url, "https://api.maple.test/mcp")
			assert.deepStrictEqual(call.body.params, {
				name: "search_traces",
				arguments: {
					start_time: RANGE.startTime,
					end_time: RANGE.endTime,
					attribute_key: "error.type",
					limit: 20,
					offset: 0,
				},
			})
		}),
	)

	it.effect("rejects multiple --attr filters in remote mode with CliUsageError", () =>
		Effect.gen(function* () {
			const { calls, layer } = makeMcpCapture()
			const error = yield* Effect.flip(
				searchTraces({
					...NO_TRACE_FILTERS,
					attributeFilters: [
						{ key: "error.type", value: "rate_limited", mode: "equals" },
						{ key: "gen_ai.tool.name", value: "run_sql", mode: "equals" },
					],
				}).pipe(Effect.provide(layer)),
			)

			assert.strictEqual(error._tag, "@maple/cli/UsageError")
			assert.strictEqual(calls.length, 0)
		}),
	)
})

describe("metricSeries", () => {
	const modeLayer = Layer.succeed(Mode, {
		resolve: Effect.succeed({ _tag: "local" as const, baseUrl: "http://127.0.0.1:4318" }),
	})
	const catalogRow = (metricName: string) => ({
		metricName,
		metricType: "gauge",
		serviceName: "api",
		metricDescription: "",
		metricUnit: "",
		dataPointCount: 10,
		firstSeen: "2026-08-15 12:00:00",
		lastSeen: "2026-08-15 12:59:00",
		isMonotonic: 0,
	})
	// A search for "queue" fills its page with longer names; only an exact lookup finds `queue`.
	const crowded = Arr.makeBy(50, (i) => catalogRow(`queue.depth.${i}`))
	const run = (name: string) =>
		Effect.runPromise(
			metricSeries({
				name,
				range: RANGE,
				bucketSeconds: 60,
				service: Option.none(),
				environment: Option.none(),
			}).pipe(
				Effect.provide(
					WarehouseExecutorFromMode.pipe(
						Layer.provideMerge(
							Layer.merge(
								modeLayer,
								Layer.succeed(
									HttpClient.HttpClient,
									HttpClient.make((request) =>
										Effect.sync(() => {
											const body =
												request.body._tag === "Uint8Array"
													? new TextDecoder().decode(request.body.body)
													: ""
											const rows = !Str.includes("metric_catalog")(body)
												? []
												: Str.includes("ILIKE")(body)
													? crowded
													: Str.includes("MetricName = 'queue'")(body)
														? [catalogRow("queue")]
														: []
											return HttpClientResponse.fromWeb(
												request,
												new Response(JSON.stringify(rows), { status: 200 }),
											)
										}),
									),
								),
							),
						),
					),
				),
			),
		)

	it("finds a metric whose name is part of fifty newer ones", async () => {
		assert.strictEqual((await run("queue"))._tag, "found")
		// and still lists the similar names when there is no such metric
		const missing = await run("queue.dep")
		assert.ok(missing._tag === "missing")
		assert.strictEqual(missing.similar.length, 50)
	})
})
