import { afterAll, beforeAll, beforeEach, describe, expect, it } from "@effect/vitest"
import { Array as Arr, DateTime, Schema, String as Str } from "effect"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { FindSlowTracesOutput, SearchTracesOutput } from "@maple/domain/mcp-outputs"
import type { McpToolResult } from "../types"
import { installFakeWarehouse, restoreWarehouse } from "../../__evals__/fake-warehouse"
import { makeEvalRuntime, markdown, runToolDirect, type EvalRuntime } from "../../__evals__/eval-runtime"

// search_traces and find_slow_traces through the registry against a fake warehouse that records
// every statement: each case asserts the SQL a parameter becomes and what the agent reads back.
// Tool results are cached per argument set, so every case uses its own service name.

const TRACE_ID = "5bf92f3577b34da6a3ce929d0e0e4736"
const SPAN_ID = "10f067aa0ba902b7"
const chTime = formatWarehouseDateTime
const TRACE_MS = DateTime.toEpochMillis(DateTime.nowUnsafe()) - 2 * 3_600_000
const startTime = `${chTime(TRACE_MS)}.000000000`

let seen: Array<string> = []
/** The keys the fake catalogue lists per map; none unless a case sets them. */
let spanKeys: ReadonlyArray<string> = []
let resourceKeys: ReadonlyArray<string> = []

const isRootList = (sql: string) => Str.includes("AS rootSpanId")(sql)
const isKeyCatalogue = (sql: string) => Str.includes("attribute_keys_hourly")(sql)
const isSpanSearch = (sql: string) => Str.includes("AS spanAttributes")(sql)
const isSlowList = (sql: string) =>
	Str.includes("FROM trace_list_mv")(sql) && Str.includes("ORDER BY durationMs DESC")(sql)
const isDurationStats = (sql: string) => Str.includes("quantilesTDigestState")(sql)

/** How often `needle` occurs in `text`. */
const occurrences = (text: string, needle: string) => Str.split(needle)(text).length - 1

let rt: EvalRuntime

beforeAll(() => {
	installFakeWarehouse(
		[
			{
				match: (sql) => {
					seen.push(sql)
					return false
				},
				rows: [],
			},
			{
				match: isKeyCatalogue,
				rows: (sql) =>
					Arr.map(
						Str.includes("AttributeScope = 'resource'")(sql) ? resourceKeys : spanKeys,
						(attributeKey) => ({ attributeKey, usageCount: 1 }),
					),
			},
			// The warehouse gives up on the searches of these two services.
			{
				match: (sql) => isRootList(sql) && Str.includes("'over-budget")(sql),
				failure: { message: "Timeout exceeded", type: "TIMEOUT_EXCEEDED" },
			},
			{
				match: isRootList,
				rows: [
					{
						traceId: TRACE_ID,
						startTime,
						endTime: startTime,
						durationMicros: 12_000,
						spanCount: 1,
						services: ["api"],
						rootSpanId: SPAN_ID,
						rootSpanName: "GET /orders",
						rootSpanKind: "Server",
						rootSpanStatusCode: "Error",
						rootSpanStatusMessage: "upstream timeout",
						rootHttpMethod: "GET",
						rootHttpRoute: "/orders",
						rootHttpStatusCode: "500",
						rootSpanAttributes: "{}",
						rootDeploymentEnv: "production",
						rootServiceVersion: "1.0.0",
						hasError: 1,
					},
				],
			},
			{
				match: isSlowList,
				rows: [
					{
						traceId: TRACE_ID,
						spanName: "GET /orders",
						serviceName: "api",
						durationMs: 812,
						statusCode: "Error",
						timestamp: startTime,
					},
				],
			},
			{
				match: isDurationStats,
				rows: [{ minDurationMs: 1, maxDurationMs: 812, p50DurationMs: 40, p95DurationMs: 300 }],
			},
		],
		undefined,
		"empty",
	)
	rt = makeEvalRuntime()
})

beforeEach(() => {
	seen = []
	spanKeys = []
	resourceKeys = []
})

afterAll(async () => {
	restoreWarehouse()
	await rt.dispose()
})

const call = (name: string, params: Record<string, unknown>) =>
	runToolDirect(rt, name, params) as Promise<McpToolResult>

const window = { start_time: chTime(TRACE_MS - 1_800_000), end_time: chTime(TRACE_MS + 1_800_000) }
const search = (params: Record<string, unknown>) => call("search_traces", { ...window, ...params })
const filtersOf = (result: McpToolResult) =>
	Schema.decodeUnknownSync(SearchTracesOutput)(result.structuredContent).filters
const only = (statements: ReadonlyArray<string>) => {
	expect(statements).toHaveLength(1)
	return statements[0] ?? ""
}
const rootList = () => only(Arr.filter(seen, isRootList))

describe("search_traces paging", () => {
	it("offers the last supported offset and stops before the next request would be clamped", async () => {
		const before = await search({ service: "paging-limit", offset: 9_999, limit: 1 })
		expect(
			Schema.decodeUnknownSync(SearchTracesOutput)(before.structuredContent).pagination?.nextOffset,
		).toBe(10_000)
		expect(markdown(before)).toContain("offset=10000")

		const last = await search({ service: "paging-limit", offset: 10_000, limit: 1 })
		expect(Schema.decodeUnknownSync(SearchTracesOutput)(last.structuredContent).pagination).toEqual({
			offset: 10_000,
			limit: 1,
			hasMore: true,
		})
		expect(markdown(last)).toContain("Narrow the time range")
		expect(markdown(last)).not.toContain("offset=10001")
	})
})

describe("search_traces span kind and status", () => {
	it("filters the entry span by kind and status code, in any casing", async () => {
		const result = await search({ service: "kind-status", span_kind: "CLIENT", status_code: "Error" })
		expect(result.isError).not.toBe(true)
		const sql = rootList()
		expect(sql).toContain("SpanKind = 'Client'")
		expect(sql).toContain("StatusCode = 'Error'")
		expect(filtersOf(result)).toMatchObject({ spanKind: "Client", statusCode: "Error" })
		const text = markdown(result)
		expect(text).toContain("Span kind: Client")
		expect(text).toContain("Status code: Error")
	})

	it("matches a status message as a case-insensitive substring", async () => {
		const result = await search({ service: "status-message", status_message: "Timeout" })
		expect(rootList()).toContain("positionCaseInsensitive(StatusMessage, 'Timeout')")
		expect(filtersOf(result).statusMessage).toBe("Timeout")
	})

	it("filters the matched span when span_name makes the search span level", async () => {
		await search({
			service: "span-level-kind",
			span_name: "db.query",
			span_name_match: "exact",
			span_kind: "client",
		})
		const sql = only(Arr.filter(seen, isSpanSearch))
		expect(sql).toContain("SpanKind = 'Client'")
		expect(sql).toContain("traces.SpanName = 'db.query'")
	})

	it("rejects an unknown kind or status code with the valid ones", async () => {
		const kind = await search({ service: "bad-kind", span_kind: "gateway" })
		expect(kind.isError).toBe(true)
		expect(markdown(kind)).toContain("internal")
		expect(markdown(kind)).toContain("consumer")
		const status = await search({ service: "bad-status", status_code: "failed" })
		expect(status.isError).toBe(true)
		expect(markdown(status)).toContain("unset")
		expect(Arr.filter(seen, isRootList)).toHaveLength(0)
	})

	it("rejects has_error and a status code that cannot both hold", async () => {
		const result = await search({ service: "contradiction", has_error: true, status_code: "ok" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("cannot both hold")
		const agree = await search({ service: "agreement", has_error: true, status_code: "error" })
		expect(agree.isError).not.toBe(true)
	})

	it("reads attribute_key=span.kind as the span's kind, and rejects a value it never holds", async () => {
		await search({ service: "key-kind", attribute_key: "span.kind", attribute_value: "producer" })
		expect(rootList()).toContain("SpanKind = 'Producer'")
		const bad = await search({
			service: "key-kind-bad",
			attribute_key: "span.kind",
			attribute_value: "x",
		})
		expect(bad.isError).toBe(true)
		expect(markdown(bad)).toContain("Internal, Server, Client, Producer, Consumer, Unspecified")
	})
})

describe("search_traces attribute_filters", () => {
	it("matches array membership with mode=has on the entry span", async () => {
		const result = await search({
			service: "has-filter",
			attribute_filters: [{ key: "feature.flags", mode: "has", value: "new-checkout" }],
		})
		expect(result.isError).not.toBe(true)
		const sql = rootList()
		expect(sql).toContain("JSONExtractArrayRaw(SpanAttributes['feature.flags'])")
		expect(sql).toContain("'new-checkout'")
		expect(sql).not.toContain("TraceId IN (SELECT")
		expect(markdown(result)).toContain("On the entry span: feature.flags has new-checkout")
	})

	it("takes several conditions as JSON text, each in its own mode and scope", async () => {
		const result = await search({
			service: "several-filters",
			attribute_filters: JSON.stringify([
				{ key: "http.route", mode: "contains", value: "/checkout" },
				{ key: "k8s.pod.name", value: "api-1", scope: "resource" },
				{ key: "status.code", value: "ERROR", negated: true },
				{ key: "retry.count", mode: "gte", value: 2 },
			]),
		})
		expect(result.isError).not.toBe(true)
		const sql = rootList()
		expect(sql).toContain("positionCaseInsensitive(SpanAttributes['http.route'], '/checkout')")
		expect(sql).toContain("ResourceAttributes['k8s.pod.name'] = 'api-1'")
		expect(sql).toContain("NOT (StatusCode = 'Error')")
		expect(sql).toContain("toFloat64OrZero(SpanAttributes['retry.count']) >= 2")
		expect(filtersOf(result).attributeFilters).toHaveLength(4)
	})

	it("rejects a kind or status the span never holds, with the valid ones", async () => {
		const result = await search({
			service: "bad-filter-kind",
			attribute_filters: [{ key: "Span.Kind", mode: "in", values: ["client", "gateway"] }],
		})
		expect(result.isError).toBe(true)
		const text = markdown(result)
		expect(text).toContain('"span.kind" has no value "gateway"')
		expect(text).toContain("Internal, Server, Client, Producer, Consumer, Unspecified")
		const membership = await search({
			service: "bad-filter-has",
			attribute_filters: [{ key: "status.code", mode: "has", value: "failed" }],
		})
		expect(markdown(membership)).toContain("Valid values: Ok, Error, Unset")
		expect(Arr.filter(seen, isRootList)).toHaveLength(0)
	})
})

describe("search_traces any_span_filters", () => {
	it("matches on any span of the trace and carries the filters to the next page", async () => {
		const result = await search({
			service: "any-span",
			limit: 1,
			any_span_filters: [
				{ key: "db.system", value: "postgresql" },
				{ key: "status.code", value: "error" },
				{ key: "cache.hit", mode: "exists", negated: true },
			],
		})
		expect(result.isError).not.toBe(true)
		const sql = rootList()
		// Two positive sets, and the exact one again inside the status set and inside the negation.
		expect(occurrences(sql, "TraceId IN (SELECT")).toBe(4)
		expect(occurrences(sql, "TraceId NOT IN (SELECT")).toBe(1)
		expect(occurrences(sql, " = 'postgresql'")).toBe(3)
		// The service filters the entry span; a matching span may be any service's.
		expect(occurrences(sql, "ServiceName = 'any-span'")).toBe(1)
		expect(sql).toContain("StatusCode = 'Error'")
		const filters = filtersOf(result)
		expect(filters.anySpanFilters).toEqual([
			{ key: "db.system", mode: "equals", value: "postgresql", scope: "span" },
			{ key: "status.code", mode: "equals", value: "error", scope: "span" },
			{ key: "cache.hit", mode: "exists", negated: true, scope: "span" },
		])
		const text = markdown(result)
		expect(text).toContain(
			"On any span: db.system = postgresql; status.code = error; not cache.hit exists (spans starting within 1 hour of the window)",
		)
		expect(text).toContain("any_span_filters=")
		expect(text).toContain("offset=1")
	})

	it("looks up a key with no scope as far outside the window as the spans it reads", async () => {
		resourceKeys = ["custom.resource.label"]
		const result = await search({
			service: "any-span-padded-keys",
			any_span_filters: [{ key: "custom.resource.label", value: "v" }],
		})
		expect(filtersOf(result).anySpanFilters).toEqual([
			{ key: "custom.resource.label", mode: "equals", value: "v", scope: "resource" },
		])
		// The window is 30 minutes either side of the trace; the spans read reach an hour further.
		const catalogue = Arr.filter(seen, isKeyCatalogue)
		expect(catalogue.length).toBeGreaterThan(0)
		expect(
			Arr.every(
				catalogue,
				(sql) =>
					Str.includes(`toDateTime('${chTime(TRACE_MS - 5_400_000)}')`)(sql) &&
					Str.includes(`<= '${chTime(TRACE_MS + 5_400_000)}'`)(sql),
			),
		).toBe(true)
	})

	it("reads attr.span.kind as the span attribute it names, whatever the resource holds", async () => {
		spanKeys = ["span.kind"]
		resourceKeys = ["attr.span.kind"]
		const result = await search({
			service: "any-span-escaped-key",
			any_span_filters: [{ key: "attr.span.kind", value: "internal-queue" }],
		})
		expect(filtersOf(result).anySpanFilters).toEqual([
			{ key: "attr.span.kind", mode: "equals", value: "internal-queue", scope: "span" },
		])
		expect(rootList()).toContain("SpanAttributes['span.kind'] = 'internal-queue'")
	})

	it("is refused with span_name, which searches spans and not traces", async () => {
		const result = await search({
			service: "any-span-span-level",
			span_name: "db.query",
			any_span_filters: [{ key: "db.system", value: "postgresql" }],
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("attribute_filters")
		const rootOnly = await search({
			service: "any-span-root-only",
			span_name: "GET /orders",
			root_only: true,
			any_span_filters: [{ key: "db.system", value: "postgresql" }],
		})
		expect(rootOnly.isError).not.toBe(true)
	})

	it("is capped, and refuses a value that would also match every span without the key", async () => {
		const tooMany = await search({
			service: "any-span-cap",
			any_span_filters: Arr.makeBy(5, (index) => ({ key: `k${index}`, value: "v" })),
		})
		expect(tooMany.isError).toBe(true)
		expect(markdown(tooMany)).toContain("at most 4")
		// Past the shared filter cap too, the message names the cap that applies here.
		const farTooMany = await search({
			service: "any-span-cap-9",
			any_span_filters: Arr.makeBy(9, (index) => ({ key: `k${index}`, value: "v" })),
		})
		expect(markdown(farTooMany)).toContain("any_span_filters takes at most 4 conditions; got 9")
		const empty = await search({
			service: "any-span-empty",
			any_span_filters: [{ key: "db.system", value: "" }],
		})
		expect(empty.isError).toBe(true)
		expect(markdown(empty)).toContain('"mode":"exists","negated":true')
		expect(Arr.filter(seen, isRootList)).toHaveLength(0)
	})

	it("reads at most 24 hours, and says the window was narrowed", async () => {
		const end = chTime(TRACE_MS)
		const result = await search({
			service: "any-span-window",
			start_time: chTime(TRACE_MS - 72 * 3_600_000),
			end_time: end,
			any_span_filters: [{ key: "db.system", value: "postgresql" }],
		})
		expect(result.isError).not.toBe(true)
		const output = Schema.decodeUnknownSync(SearchTracesOutput)(result.structuredContent)
		expect(output.timeRange).toEqual({ start: chTime(TRACE_MS - 24 * 3_600_000), end })
		expect(rootList()).toContain(`traces.Timestamp >= '${chTime(TRACE_MS - 24 * 3_600_000)}'`)
		expect(markdown(result)).toContain("covers at most 1 day: start_time moved to")
		// Without an any-span condition the same window is searched whole.
		seen = []
		await search({
			service: "plain-window",
			start_time: chTime(TRACE_MS - 72 * 3_600_000),
			end_time: end,
		})
		expect(rootList()).toContain(`traces.Timestamp >= '${chTime(TRACE_MS - 72 * 3_600_000)}'`)
	})

	it("refuses exists on kind or status code, which every span has", async () => {
		const result = await search({
			service: "any-span-always",
			any_span_filters: [{ key: "Span.Kind", mode: "exists", negated: true }],
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("true of every span")
		expect(Arr.filter(seen, isRootList)).toHaveLength(0)
		// A status message is not always set, so its exists check stays.
		const message = await search({
			service: "any-span-message",
			any_span_filters: [{ key: "status.message", mode: "exists" }],
		})
		expect(message.isError).not.toBe(true)
	})

	it("explains a budget failure by the any-span read, not by a missing service filter", async () => {
		const anySpan = await search({
			service: "over-budget-any-span",
			any_span_filters: [{ key: "status.code", value: "error" }],
		})
		expect(anySpan.isError).toBe(true)
		expect(markdown(anySpan)).toContain("`service` does not make it cheaper")
		expect(markdown(anySpan)).not.toContain("filter by service")
		const plain = await search({ service: "over-budget-plain" })
		expect(plain.isError).toBe(true)
		expect(markdown(plain)).toContain("filter by service")
	})

	it("rejects a status code no span holds", async () => {
		const result = await search({
			service: "any-span-bad-status",
			any_span_filters: [{ key: "status.code", value: "failed" }],
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("Valid values: Ok, Error, Unset")
	})
})

describe("find_slow_traces span kind and status", () => {
	it("narrows the list and its percentiles to the root span's kind and status", async () => {
		const result = await call("find_slow_traces", {
			...window,
			service: "slow-kind",
			span_kind: "Server",
			status_code: "error",
		})
		expect(result.isError).not.toBe(true)
		const output = Schema.decodeUnknownSync(FindSlowTracesOutput)(result.structuredContent)
		expect(output).toMatchObject({ spanKind: "Server", statusCode: "Error" })
		for (const sql of [only(Arr.filter(seen, isSlowList)), only(Arr.filter(seen, isDurationStats))]) {
			expect(sql).toContain("SpanKind = 'Server'")
			expect(sql).toContain("StatusCode = 'Error'")
		}
		expect(markdown(result)).toContain("Root span kind: Server")
	})

	it("rejects an unknown kind with the valid ones", async () => {
		const result = await call("find_slow_traces", { ...window, service: "slow-bad", span_kind: "edge" })
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("producer")
	})
})
