import { ok } from "node:assert"
import { beforeEach, describe, expect, it } from "bun:test"
import {
	Arbitrary,
	Cause,
	DateTime,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { FetchHttpClient } from "effect/http"
import { encodePublicId, V2LogSearchParams, V2TelemetryWindowQuery } from "@maple/domain/http/v2"
import { MAX_LIST_RANGE_SECONDS, timeWindowViolation } from "@maple/query-engine"
import { CliNotFoundError } from "../lib/errors"
import { Mode } from "./mode"
import { metricSeries } from "./operations"
import * as Remote from "./remote-ops"
import { resolveRangeChecked } from "./time"
import { makeV2Client, toV2Window } from "./v2-client"
import { WarehouseExecutorFromMode } from "./warehouse"

// These tests exist because the endpoint this replaced broke silently.
//
// The old remote executor POSTed `{ pipe, params }` while the server contract
// had been renamed to `pipeName`. Every remote command failed payload decode
// for months, and the executor's test never noticed — it stubbed `fetch` and
// asserted only on the decoded response, never on the request it sent.
//
// So the rule here: assert the OUTBOUND request. URL, method, and body shape
// are the contract with the server, and they are what drifts.
//
// Run plain awaited tests because the recorder and responder are shared within
// this file. Supply the fetch stub through Effect's service context: a global
// replacement depends on whether another suite has already built an HTTP client.

interface CapturedRequest {
	readonly url: string
	readonly method: string
	readonly authorization: string | null
	readonly body: Record<string, unknown>
}

type StubResponse = Record<string, unknown>

const decodeCapturedBody = Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))

let requests: Array<CapturedRequest> = []
let responder: (url: string) => StubResponse = () => ({})

const fetchStub = Object.assign(
	async (input: string | URL | Request, init?: RequestInit) => {
		// Read through `Request` rather than poking at `init.body`: the HTTP client
		// may send a stream or a Uint8Array, and stringifying those yields garbage
		// instead of the payload we mean to assert on.
		const request =
			input instanceof Request && init === undefined
				? input
				: new Request(input instanceof Request ? input.url : String(input), init)
		const text = await request.clone().text()
		requests.push({
			url: request.url,
			method: Str.toUpperCase(request.method),
			authorization: request.headers.get("authorization"),
			body: text.length > 0 ? decodeCapturedBody(JSON.parse(text)) : {},
		})
		return new Response(JSON.stringify(responder(request.url)), {
			status: 200,
			headers: { "content-type": "application/json" },
		})
	},
	{ preconnect: globalThis.fetch.preconnect },
) satisfies typeof fetch

const stubV2 = (respond: (url: string) => StubResponse) => {
	responder = respond
	return requests
}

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

const v2Client = makeV2Client("https://api.maple.test", "maple_ak_testtoken").pipe(
	Effect.provide(FetchHttpClient.layer),
	Effect.provideService(FetchHttpClient.Fetch, fetchStub),
)

const listEnvelope = (data: ReadonlyArray<unknown>) => ({
	object: "list",
	data,
	has_more: false,
	next_cursor: null,
})

beforeEach(() => {
	requests = []
	responder = () => listEnvelope([])
})

describe("remote-ops request shapes", () => {
	it("listServices GETs /v2/services with the window and a bearer token", async () => {
		const requests = stubV2(() => listEnvelope([]))
		await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.listServices(v2, { range: RANGE, environment: Option.none() }),
			),
		)

		expect(requests).toHaveLength(1)
		const request = requests[0]
		ok(request !== undefined)
		expect(request.method).toBe("GET")
		expect(request.authorization).toBe("Bearer maple_ak_testtoken")
		const url = new URL(request.url)
		expect(url.pathname).toBe("/v2/services")
		// The window must be ISO-8601 UTC; the CLI's own `Range` is
		// ClickHouse-style and the v2 `Timestamp` schema rejects it.
		expect(url.searchParams.get("start_time")).toBe("2026-08-15T12:00:00.000Z")
		expect(url.searchParams.get("end_time")).toBe("2026-08-15T13:00:00.000Z")
	})

	it("listServices reads every page, so a name past the first hundred is still found", async () => {
		const service = (index: number) => ({
			object: "service",
			name: `service-${index}`,
			service_namespaces: [],
			deployment_environments: [],
			throughput: 1,
			traced_throughput: 1,
			span_count: 1,
			has_sampling: false,
			sampling_weight: 1,
			error_count: 0,
			error_rate: 0,
			p50_latency_ms: 1,
			p95_latency_ms: 1,
			p99_latency_ms: 1,
		})
		const requests = stubV2((url) => {
			const page = Number(new URL(url).searchParams.get("cursor") ?? "0")
			const rows = Arr.makeBy(page === 21 ? 20 : 100, (index) => service(page * 100 + index))
			return page === 21
				? listEnvelope(rows)
				: { ...listEnvelope(rows), has_more: true, next_cursor: String(page + 1) }
		})
		const services = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.listServices(v2, { range: RANGE, environment: Option.none() }),
			),
		)
		expect(requests).toHaveLength(22)
		expect(services).toHaveLength(2120)
		expect(services.at(-1)?.name).toBe("service-2119")
	})

	it("searchTraces POSTs /v2/traces/search scoped to root spans", async () => {
		const requests = stubV2(() => listEnvelope([]))
		await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.searchTraces(v2, {
					...NO_TRACE_FILTERS,
					service: Option.some("api"),
					hasError: true,
					limit: 5,
				}),
			),
		)

		expect(requests).toHaveLength(1)
		const request = requests[0]
		ok(request !== undefined)
		expect(request.method).toBe("POST")
		expect(new URL(request.url).pathname).toBe("/v2/traces/search")
		expect(request.body).toMatchObject({
			start_time: "2026-08-15T12:00:00.000Z",
			end_time: "2026-08-15T13:00:00.000Z",
			limit: 5,
			// Without span_scope the endpoint would return non-root spans and the
			// rows would no longer describe one trace each.
			filters: { span_scope: "root", service_name: "api", has_error: true },
		})
	})

	it("searchTraces reads a later page from the same root search, past the cursor cap", async () => {
		const traceId = (index: number) => Str.padStart(32, "0")(String(index))
		const trace = (index: number) => ({
			id: traceId(index),
			object: "trace",
			start_time: "2026-08-15T12:00:00.000Z",
			duration_ms: 1,
			root_span_name: "GET /",
			root_span_kind: "Server",
			root_service_name: "api",
			root_status_code: "Ok",
			root_has_error: false,
			deployment_environment: "production",
			service_namespace: null,
			http_method: null,
			http_route: null,
			http_status_code: null,
		})
		const requests = stubV2(() =>
			requests.length === 1
				? { ...listEnvelope(Arr.makeBy(100, trace)), has_more: true, next_cursor: "page-2" }
				: {
						...listEnvelope(Arr.makeBy(21, (index) => trace(100 + index))),
						has_more: true,
						next_cursor: "page-3",
					},
		)
		const out = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.searchTraces(v2, {
					...NO_TRACE_FILTERS,
					environment: Option.some("production"),
					limit: 20,
					offset: 100,
				}),
			),
		)

		expect(Arr.map(out.spans, (span) => String(span.traceId))).toEqual(
			Arr.makeBy(20, (index) => traceId(100 + index)),
		)
		expect(out.pagination).toEqual({ offset: 100, limit: 20, hasMore: true })
		expect(Arr.map(requests, (request) => request.body)).toMatchObject([
			{ limit: 100, filters: { span_scope: "root", deployment_environment: "production" } },
			{ limit: 21, cursor: "page-2", filters: { span_scope: "root" } },
		])
	})

	it("searchTraces refuses an offset that would read a thousand pages", async () => {
		const requests = stubV2(() => listEnvelope([]))
		const exit = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Effect.exit(Remote.searchTraces(v2, { ...NO_TRACE_FILTERS, offset: 100_000 })),
			),
		)
		expect(Exit.isFailure(exit)).toBe(true)
		expect(requests).toHaveLength(0)
	})

	it("searchTraces refuses a span-name filter instead of silently searching roots", async () => {
		const requests = stubV2(() => listEnvelope([]))
		const exit = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Effect.exit(
					Remote.searchTraces(v2, { ...NO_TRACE_FILTERS, spanName: Option.some("GET /checkout") }),
				),
			),
		)

		expect(Exit.isFailure(exit)).toBe(true)
		// The point is that it never reached the network: a root-span answer to a
		// span-name query looks valid and is wrong.
		expect(requests).toHaveLength(0)
	})

	it("searchLogs refuses --offset rather than ignoring it", async () => {
		const requests = stubV2(() => listEnvelope([]))
		const exit = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Effect.exit(
					Remote.searchLogs(v2, {
						range: RANGE,
						service: Option.none(),
						severity: Option.none(),
						search: Option.none(),
						traceId: Option.none(),
						environment: Option.none(),
						limit: 20,
						offset: 40,
						includeAttributes: false,
					}),
				),
			),
		)

		expect(Exit.isFailure(exit)).toBe(true)
		expect(requests).toHaveLength(0)
	})

	it("inspectTrace derives the log window from the trace's own bounds", async () => {
		const traceId = "7f3a4b5c6d7e8f901234567890abcdef"
		const requests = stubV2((url) =>
			Str.includes("/logs/search")(url)
				? listEnvelope([])
				: {
						id: traceId,
						object: "trace",
						start_time: "2026-08-15T12:30:00.000Z",
						end_time: "2026-08-15T12:30:02.000Z",
						duration_ms: 2000,
						span_count: 0,
						service_count: 0,
						truncated: false,
						spans: [],
					},
		)
		await Effect.runPromise(Effect.flatMap(v2Client, (v2) => Remote.inspectTrace(v2, { traceId })))

		expect(requests).toHaveLength(2)
		expect(new URL(Arr.getUnsafe(requests, 0).url).pathname).toBe(`/v2/traces/${traceId}`)
		// `maple trace <id>` takes no time flags, so the window has to come from
		// the trace itself — a wrong window here silently drops its logs.
		expect(Arr.getUnsafe(requests, 1).body).toMatchObject({
			start_time: "2026-08-15T12:30:00.000Z",
			// 1 ms past the trace's end: its bounds are truncated to the millisecond.
			end_time: "2026-08-15T12:30:02.001Z",
			filters: { trace_id: traceId },
		})
	})

	it("inspectTrace widens the log window when every span shares one instant", async () => {
		const traceId = "671403778c461093dbe435b41b677d18"
		const requests = stubV2((url) =>
			Str.includes("/logs/search")(url)
				? listEnvelope([])
				: {
						id: traceId,
						object: "trace",
						start_time: "2026-10-24T22:04:19.898Z",
						end_time: "2026-10-24T22:04:19.898Z",
						duration_ms: 0,
						span_count: 0,
						service_count: 0,
						truncated: false,
						spans: [],
					},
		)
		await Effect.runPromise(Effect.flatMap(v2Client, (v2) => Remote.inspectTrace(v2, { traceId })))

		// The logs search rejects `end_time == start_time` with invalid_time_range.
		expect(Arr.getUnsafe(requests, 1).body).toMatchObject({
			start_time: "2026-10-24T22:04:19.898Z",
			end_time: "2026-10-24T22:04:19.899Z",
		})
	})

	it("inspectTrace returns a log on a shared window boundary once", async () => {
		const traceId = "7f3a4b5c6d7e8f901234567890abcdef"
		const boundaryLog = {
			id: encodePublicId("log", "boundary-log"),
			object: "log",
			timestamp: "2026-08-22T12:00:00.000Z",
			severity_text: "INFO",
			severity_number: 9,
			service_name: "worker",
			body: "tick",
			trace_id: traceId,
			span_id: null,
			log_attributes: {},
			resource_attributes: {},
		}
		const requests = stubV2((url) =>
			Str.includes("/logs/search")(url)
				? listEnvelope([boundaryLog])
				: {
						id: traceId,
						object: "trace",
						start_time: "2026-08-15T12:00:00.000Z",
						end_time: "2026-08-25T12:00:00.000Z",
						duration_ms: 10 * 86_400_000,
						span_count: 0,
						service_count: 0,
						truncated: false,
						spans: [],
					},
		)
		const output = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) => Remote.inspectTrace(v2, { traceId })),
		)

		// A 10-day trace takes two 7-day-capped searches, and both return the log.
		expect(Arr.filter(requests, (r) => Str.includes("/logs/search")(r.url))).toHaveLength(2)
		expect(output.logs).toHaveLength(1)
	})

	it("listMetrics returns local mode's column names, not the v2 wire names", async () => {
		stubV2(() =>
			listEnvelope([
				{
					object: "metric",
					name: "http.server.duration",
					type: "histogram",
					service_name: "api",
					description: "Request duration",
					unit: "ms",
					is_monotonic: false,
					data_point_count: 42,
					first_seen: "2026-08-15T12:00:00.000Z",
					last_seen: "2026-08-15T13:00:00.000Z",
				},
			]),
		)
		const rows = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.listMetrics(v2, {
					range: RANGE,
					service: Option.none(),
					search: Option.none(),
					limit: 20,
				}),
			),
		)

		// `maple metrics` prints the row's own keys, so a pass-through of the v2
		// resource renamed every column when the same command ran remotely.
		expect(rows[0]).toEqual({
			metricName: "http.server.duration",
			metricType: "histogram",
			serviceName: "api",
			metricDescription: "Request duration",
			metricUnit: "ms",
			dataPointCount: 42,
			firstSeen: "2026-08-15T12:00:00.000Z",
			lastSeen: "2026-08-15T13:00:00.000Z",
			isMonotonic: false,
		})
	})

	it("metricSeries finds the exact name past the first page of longer ones", async () => {
		const metric = (name: string) => ({
			object: "metric",
			name,
			type: "gauge",
			service_name: "api",
			description: "",
			unit: "",
			is_monotonic: false,
			data_point_count: 1,
			first_seen: "2026-08-15T12:00:00.000Z",
			last_seen: "2026-08-15T13:00:00.000Z",
		})
		stubV2((url) => {
			if (Str.includes("/timeseries")(url))
				return {
					object: "metric_timeseries",
					aggregation: "avg",
					start_time: "2026-08-15T12:00:00.000Z",
					end_time: "2026-08-15T13:00:00.000Z",
					bucket_seconds: 60,
					group_by: null,
					series: [],
				}
			if (Str.includes("cursor=page-3")(url)) return expect.unreachable("read past the exact name")
			return Str.includes("cursor=")(url)
				? { ...listEnvelope([metric("queue")]), has_more: true, next_cursor: "page-3" }
				: {
						...listEnvelope(Arr.makeBy(100, (i) => metric(`queue.depth.${i}`))),
						has_more: true,
						next_cursor: "page-2",
					}
		})
		const result = await Effect.runPromise(
			metricSeries({
				name: "queue",
				range: RANGE,
				bucketSeconds: 60,
				service: Option.none(),
				environment: Option.none(),
			}).pipe(
				Effect.provide(
					WarehouseExecutorFromMode.pipe(
						Layer.provideMerge(
							Layer.succeed(Mode, {
								resolve: Effect.succeed({
									_tag: "remote" as const,
									apiUrl: "https://api.example.com",
									token: "maple_ak_test",
									orgId: undefined,
								}),
							}),
						),
						Layer.provideMerge(FetchHttpClient.layer),
						Layer.provide(Layer.succeed(FetchHttpClient.Fetch, fetchStub)),
					),
				),
			),
		)
		expect(result._tag).toBe("found")
	})

	it("tracesTimeseries merges the per-aggregation series onto local mode's columns", async () => {
		const point = (value: number) => ({
			object: "trace_timeseries",
			aggregation: "count",
			start_time: "2026-08-15T12:00:00.000Z",
			end_time: "2026-08-15T13:00:00.000Z",
			bucket_seconds: 60,
			group_by: null,
			series: [{ group: null, points: [{ timestamp: "2026-08-15T12:00:00.000Z", value }] }],
		})
		let call = 0
		stubV2(() => point(++call))
		const rows = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.tracesTimeseries(v2, {
					range: RANGE,
					service: Option.none(),
					spanName: Option.none(),
					groupBy: "none",
					errorsOnly: false,
					environment: Option.none(),
					bucketSeconds: Option.none(),
				}),
			),
		)

		expect(rows).toHaveLength(1)
		expect(Rec.keys(Arr.getUnsafe(rows, 0)).sort()).toEqual(
			[
				"avgDuration",
				"bucket",
				"count",
				"errorRate",
				"groupName",
				"p50Duration",
				"p95Duration",
				"p99Duration",
			].sort(),
		)
	})

	it("tracesBreakdown asks for no more groups than the API serves in one read", async () => {
		const seen = stubV2(() => ({
			object: "trace_breakdown",
			aggregation: "count",
			start_time: "2026-08-15T12:00:00.000Z",
			end_time: "2026-08-15T13:00:00.000Z",
			group_by: "service",
			data: [],
		}))
		await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.tracesBreakdown(v2, {
					range: RANGE,
					service: Option.none(),
					spanName: Option.none(),
					groupBy: "service",
					limit: 500,
					errorsOnly: false,
					environment: Option.none(),
				}),
			),
		)
		expect(Arr.map(seen, (request) => request.body.limit)).toContain(100)
		expect(Arr.map(seen, (request) => request.body.limit)).not.toContain(500)
	})
})

describe("inspectTrace not found", () => {
	it("turns a trace_not_found envelope into CliNotFoundError", async () => {
		const notFound = Object.assign(
			async () =>
				new Response(
					JSON.stringify({
						error: {
							_tag: "@maple/http/v2/TraceNotFoundError",
							type: "not_found_error",
							code: "trace_not_found",
							title: "Trace not found",
							message: "No such trace.",
							retryable: false,
							recovery: "none",
						},
					}),
					{ status: 404, headers: { "content-type": "application/json" } },
				),
			{ preconnect: globalThis.fetch.preconnect },
		) satisfies typeof fetch
		const client = makeV2Client("https://api.maple.test", "maple_ak_testtoken").pipe(
			Effect.provide(FetchHttpClient.layer),
			Effect.provideService(FetchHttpClient.Fetch, notFound),
		)
		const exit = await Effect.runPromise(
			Effect.flatMap(client, (v2) =>
				Effect.exit(Remote.inspectTrace(v2, { traceId: "0af7651916cd43dd8448eb211c80319c" })),
			),
		)
		expect(Exit.isFailure(exit)).toBe(true)
		const failure = Exit.isFailure(exit) ? Cause.findErrorOption(exit.cause) : Option.none()
		const error = Option.getOrUndefined(failure)
		expect(error).toBeInstanceOf(CliNotFoundError)
		// The hint is what turns a dead end into a next step.
		expect(error).toMatchObject({ hint: expect.stringContaining("maple traces") })
	})
})

describe("serviceHasTelemetry", () => {
	const clientAnswering = (status: number, body: unknown) => {
		const urls: Array<string> = []
		const respond = Object.assign(
			async (input: string | URL | Request) => {
				urls.push(input instanceof Request ? input.url : String(input))
				return new Response(JSON.stringify(body), {
					status,
					headers: { "content-type": "application/json" },
				})
			},
			{ preconnect: globalThis.fetch.preconnect },
		) satisfies typeof fetch
		const client = makeV2Client("https://api.maple.test", "maple_ak_testtoken").pipe(
			Effect.provide(FetchHttpClient.layer),
			Effect.provideService(FetchHttpClient.Fetch, respond),
		)
		return { urls, client }
	}
	const check = (status: number, body: unknown) => {
		const { urls, client } = clientAnswering(status, body)
		return Effect.runPromise(
			Effect.flatMap(client, (v2) =>
				Remote.serviceHasTelemetry(v2, { service: "checkout", range: RANGE }),
			),
		).then((present) => ({ present, urls }))
	}

	it("looks the service up by name rather than in a list page", async () => {
		const { present, urls } = await check(200, {
			object: "service",
			name: "checkout",
			service_namespaces: [],
			deployment_environments: ["production"],
			throughput: 5,
			traced_throughput: 5,
			span_count: 5,
			error_count: 0,
			error_rate: 0,
			p50_latency_ms: 1,
			p95_latency_ms: 2,
			p99_latency_ms: 3,
			has_sampling: false,
			sampling_weight: 1,
		})
		expect(present).toBe(true)
		const url = new URL(Arr.getUnsafe(urls, 0))
		expect(url.pathname).toBe("/v2/services/checkout")
		expect(url.searchParams.get("start_time")).toBe("2026-08-15T12:00:00.000Z")
	})

	it("reads service_not_found as no telemetry", async () => {
		const { present } = await check(404, {
			error: {
				_tag: "@maple/http/v2/ServiceNotFoundError",
				type: "not_found_error",
				code: "service_not_found",
				title: "Service not found",
				message: "No such service.",
				retryable: false,
				recovery: "none",
			},
		})
		expect(present).toBe(false)
	})
})

// Property tests for windows the CLI builds itself. The server refuses an empty
// window and one wider than the endpoint's cap; these generate inputs skewed
// toward exactly those edges and check every window against the server's rule.
describe("remote-ops window properties", () => {
	const int = (minimum: number, maximum: number) =>
		Arbitrary.schema(Schema.Int.check(Schema.isBetween({ minimum, maximum })))
	const pick = <const L extends ReadonlyArray<string>>(literals: L) =>
		Arbitrary.schema(Schema.Literals(literals))

	const DAY_MS = 86_400_000
	const SEARCH_CAP_MS = MAX_LIST_RANGE_SECONDS * 1000
	// 2020-01-01 .. 2030-01-01, as epoch ms.
	const epochMs = int(1_577_836_800_000, 1_893_456_000_000)
	const decodeLogSearch = Schema.decodeUnknownOption(V2LogSearchParams)
	const decodeWindowQuery = Schema.decodeUnknownOption(V2TelemetryWindowQuery)

	it("covers both ends of a trace with adjacent, server-valid log windows", async () => {
		// A subsecond start catches rounding. Exercise both sides of the split
		// and a long trace that needs several requests.
		const startMs = 1_700_000_000_999
		for (const durationMs of [
			0,
			1,
			5,
			SEARCH_CAP_MS - 1,
			SEARCH_CAP_MS,
			SEARCH_CAP_MS + 1,
			2 * SEARCH_CAP_MS,
			60 * DAY_MS,
		]) {
			const covered = await Effect.runPromise(
				Effect.gen(function* () {
					const start = DateTime.formatIso(DateTime.makeUnsafe(startMs))
					const sent = stubV2((url) =>
						Str.includes("/logs/search")(url)
							? listEnvelope([])
							: {
									id: "671403778c461093dbe435b41b677d18",
									object: "trace",
									start_time: start,
									end_time: DateTime.formatIso(DateTime.makeUnsafe(startMs + durationMs)),
									duration_ms: durationMs,
									span_count: 0,
									service_count: 0,
									truncated: false,
									spans: [],
								},
					)
					const before = sent.length
					const v2 = yield* v2Client
					yield* Remote.inspectTrace(v2, { traceId: "671403778c461093dbe435b41b677d18" })
					const searches = Arr.map(
						Arr.filter(sent.slice(before), (r) => Str.includes("/logs/search")(r.url)),
						(r) => decodeLogSearch(r.body),
					)
					if (!Arr.every(searches, Option.isSome)) return false
					const windows = Arr.map(searches, (search) => ({
						startMs: Date.parse(search.value.start_time),
						endMs: Date.parse(search.value.end_time),
					})).sort((a, b) => a.startMs - b.startMs)
					// Every window is one the logs search serves (it reads the raw logs
					// table, so it carries the list cap). Logs keep nanoseconds, so the
					// windows share boundaries and reach past the millisecond-truncated end.
					return (
						windows.length > 0 &&
						Arr.every(
							windows,
							(w) =>
								timeWindowViolation(w.startMs, w.endMs, MAX_LIST_RANGE_SECONDS) === undefined,
						) &&
						Arr.getUnsafe(windows, 0).startMs === startMs &&
						Arr.every(
							windows,
							(w, i) => i === 0 || w.startMs === Arr.getUnsafe(windows, i - 1).endMs,
						) &&
						Arr.getUnsafe(windows, windows.length - 1).endMs > startMs + durationMs
					)
				}),
			)
			expect({ durationMs, covered }).toEqual({ durationMs, covered: true })
		}
	})

	it("every range the CLI accepts becomes a non-empty v2 window", async () => {
		// `--start`/`--end` one second either side of each other, or the same instant.
		const flags = Arbitrary.all({
			since: pick(["0m", "1m", "30m", "6h", "7d", "2w"]),
			startMs: epochMs,
			deltaSeconds: Arbitrary.flatMap(pick(["near", "any"]), (gap) =>
				gap === "near" ? int(-1, 1) : int(-7 * 86_400, 7 * 86_400),
			),
			bounds: pick(["both", "start", "end", "none"]),
		})
		const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(Math.floor(ms / 1000) * 1000))
		const result = await Effect.runPromise(
			Arbitrary.checkEffect(flags, ({ since, startMs, deltaSeconds, bounds }) =>
				resolveRangeChecked({
					since,
					start:
						bounds === "both" || bounds === "start" ? Option.some(iso(startMs)) : Option.none(),
					end:
						bounds === "both" || bounds === "end"
							? Option.some(iso(startMs + deltaSeconds * 1000))
							: Option.none(),
				}).pipe(
					Effect.map((range) => {
						return Option.exists(
							decodeWindowQuery(toV2Window(range)),
							(window) =>
								timeWindowViolation(
									Date.parse(window.start_time),
									Date.parse(window.end_time),
									Number.POSITIVE_INFINITY,
								) === undefined,
						)
					}),
					// A refused range never reaches the server, which is the point.
					Effect.catchTag("@maple/cli/TimeRangeError", () => Effect.succeed(true)),
				),
			),
		)
		expect(Arbitrary.formatCheckFailure(result)).toBeUndefined()
	})
})

const INCIDENT_ID = "inc_tC4d9V79DCDzgbGKhAnff9"
const INCIDENT = {
	id: INCIDENT_ID,
	object: "alert_incident",
	rule_id: "alrt_gU26thvJECdQvu54Ad9jiz",
	rule_name: "Checkout error rate",
	group_key: "checkout",
	signal_type: "error_rate",
	severity: "critical",
	peak_severity: "critical",
	status: "open",
	comparator: "gt",
	threshold: 0.05,
	threshold_upper: null,
	first_triggered_at: "2026-07-15T09:10:00.000Z",
	last_triggered_at: "2026-07-15T09:40:00.000Z",
	resolved_at: null,
	last_observed_value: 0.09,
	last_sample_count: 132,
	dedupe_key: "k",
	last_delivered_event_type: null,
	last_notified_at: null,
	hold_reason: null,
	held_since: null,
	acknowledged_at: null,
	acknowledged_by: null,
	acknowledged_via: null,
	first_acknowledged_at: null,
	error_issue_id: null,
	escalation: null,
	silence_id: null,
	silenced_at: null,
}

describe("alert incidents", () => {
	it("lists open incidents that paged me, with the public id a later ack takes", async () => {
		const requests = stubV2(() => ({ ...listEnvelope([INCIDENT]), has_more: true, next_cursor: "next" }))
		const result = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.listAlertIncidents(v2, {
					status: "open",
					pagedMe: true,
					rule: Option.some(INCIDENT.rule_id),
					limit: 500,
					cursor: Option.none(),
				}),
			),
		)

		const request = requests[0]
		ok(request !== undefined)
		const url = new URL(request.url)
		expect(url.pathname).toBe("/v2/alerts/incidents")
		expect(Rec.fromEntries(url.searchParams)).toEqual({
			limit: "100",
			status: "open",
			paged: "me",
			rule_id: INCIDENT.rule_id,
		})
		expect(result.nextCursor).toBe("next")
		expect(result.incidents[0]).toMatchObject({
			id: INCIDENT_ID,
			ruleId: INCIDENT.rule_id,
			group: "checkout",
			acknowledgedBy: null,
		})
	})

	it("asks for no status when listing all", async () => {
		const requests = stubV2(() => listEnvelope([]))
		await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.listAlertIncidents(v2, {
					status: "all",
					pagedMe: false,
					rule: Option.none(),
					limit: 20,
					cursor: Option.some("next"),
				}),
			),
		)
		const request = requests[0]
		ok(request !== undefined)
		expect(Rec.fromEntries(new URL(request.url).searchParams)).toEqual({ limit: "20", cursor: "next" })
	})

	it.each(["acknowledge", "unacknowledge", "resolve"] as const)(
		"POSTs %s for the incident",
		async (action) => {
			const requests = stubV2(() => INCIDENT)
			await Effect.runPromise(
				Effect.flatMap(v2Client, (v2) =>
					Remote.respondToAlertIncident(v2, { id: INCIDENT_ID, action }),
				),
			)
			const request = requests[0]
			ok(request !== undefined)
			expect(request.method).toBe("POST")
			expect(new URL(request.url).pathname).toBe(`/v2/alerts/incidents/${INCIDENT_ID}/${action}`)
		},
	)

	it.each([
		[
			404,
			"@maple/http/errors/AlertIncidentNotFoundError",
			"not_found_error",
			"alert_incident_not_found",
			"Alert incident not found",
			`incident ${INCIDENT_ID} not found in the workspace`,
		],
		[
			409,
			"@maple/http/errors/AlertIncidentResolvedError",
			"conflict_error",
			"alert_incident_resolved",
			"Alert incident already resolved",
			`incident ${INCIDENT_ID} is already resolved`,
		],
	])("says why a %i refused the answer", async (status, _tag, type, code, title, message) => {
		const refusal = Object.assign(
			async () =>
				Response.json(
					{
						error: {
							_tag,
							type,
							code,
							title,
							message: status === 404 ? "No such alert incident." : "Already resolved",
							...(status === 404 ? { param: "id" } : undefined),
							retryable: false,
							recovery: "none",
						},
					},
					{ status },
				),
			{ preconnect: globalThis.fetch.preconnect },
		) satisfies typeof fetch
		const error = await Effect.runPromise(
			makeV2Client("https://api.maple.test", "maple_ak_testtoken").pipe(
				Effect.provide(FetchHttpClient.layer),
				Effect.flatMap((v2) =>
					Remote.respondToAlertIncident(v2, { id: INCIDENT_ID, action: "resolve" }),
				),
				Effect.provideService(FetchHttpClient.Fetch, refusal),
				Effect.flip,
			),
		)
		expect(error).toMatchObject({ message })
	})

	it("refuses an id of another kind before any request", async () => {
		const requests = stubV2(() => INCIDENT)
		const error = await Effect.runPromise(
			Effect.flatMap(v2Client, (v2) =>
				Remote.respondToAlertIncident(v2, { id: INCIDENT.rule_id, action: "resolve" }),
			).pipe(Effect.flip),
		)
		expect(error).toMatchObject({
			_tag: "@maple/cli/UsageError",
			hint: "find the id with `maple incidents`",
		})
		expect(requests).toHaveLength(0)
	})
})
