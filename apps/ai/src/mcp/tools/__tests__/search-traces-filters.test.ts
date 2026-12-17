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
/** The page's span counts and root state, read off `trace_index` by trace id. */
const isSizeRead = (sql: string) => Str.includes(" AS counted")(sql)
/** The query engine's list of whole traces, which pages over `trace_index`. */
const isSizeList = (sql: string) => Str.includes(" AS rootless")(sql)

/** The page's models, tokens and cost, read off the GenAI span index by trace id. */
const isGenAiRead = (sql: string) => Str.includes("FROM ai_trace_index")(sql)
let genAiRows: ReadonlyArray<Record<string, unknown>> = []
/** How long the fake trace's root ran; 12ms unless a case sets it. */
let rootDurationMicros = 12_000

/** What the index holds for the fake trace; nothing unless a case sets it. */
let sizeRows: ReadonlyArray<Record<string, unknown>> = []
let sizeReadFails = false
const sized = (spanCount: number, hasRoot: 0 | 1, counted: 0 | 1 = 1) => [
	{ traceId: TRACE_ID, spanCount, hasRoot, counted },
]
/** A whole-trace row as the grouped list returns it. */
let wholeTraces: ReadonlyArray<Record<string, unknown>> = []
const wholeTrace = (spanCount: number, rootless: 0 | 1) => ({
	traceId: TRACE_ID,
	startTime,
	startSecond: chTime(TRACE_MS),
	endTime: startTime,
	durationMicros: 2_400_000,
	rootDurationMicros: 2_400_000,
	spanCount,
	services: ["worker", "api"],
	rootSpanName: "orders.process",
	rootSpanKind: "Consumer",
	rootSpanStatusCode: "Ok",
	rootHttpMethod: "",
	rootHttpRoute: "",
	rootHttpStatusCode: "",
	rootSpanAttributes: "{}",
	hasError: 0,
	rootless,
})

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
			{
				match: (sql) => isSizeRead(sql) && sizeReadFails,
				failure: {
					message: "Unknown table expression identifier 'trace_index'",
					type: "UNKNOWN_TABLE",
				},
			},
			{ match: isSizeRead, rows: () => sizeRows },
			{ match: isSizeList, rows: () => wholeTraces },
			{ match: isGenAiRead, rows: () => genAiRows },
			// The warehouse gives up on the searches of these two services.
			{
				match: (sql) => isRootList(sql) && Str.includes("'over-budget")(sql),
				failure: { message: "Timeout exceeded", type: "TIMEOUT_EXCEEDED" },
			},
			{
				match: isRootList,
				rows: () => [
					{
						traceId: TRACE_ID,
						startTime,
						endTime: startTime,
						durationMicros: rootDurationMicros,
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
	sizeRows = []
	sizeReadFails = false
	wholeTraces = []
	genAiRows = []
	rootDurationMicros = 12_000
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

const tracesOf = (result: McpToolResult) =>
	Schema.decodeUnknownSync(SearchTracesOutput)(result.structuredContent).traces
const paginationOf = (result: McpToolResult) =>
	Schema.decodeUnknownSync(SearchTracesOutput)(result.structuredContent).pagination

describe("search_traces span count and root state on rows", () => {
	it("a trace row carries the span count the index holds, and no marker when its root is stored", async () => {
		sizeRows = sized(412, 1)
		const result = await search({ service: "rows-counted" })
		expect(tracesOf(result)).toMatchObject([{ traceId: TRACE_ID, spanCount: 412 }])
		expect(tracesOf(result)[0]).not.toHaveProperty("rootless")
		expect(only(Arr.filter(seen, isSizeRead))).toContain(`'${TRACE_ID}'`)
		const text = markdown(result)
		expect(text).toContain("| GET /orders | 12.0ms | 412 | api |")
		expect(text).not.toContain("(no root)")
	})

	it("a trace with no root in the index's reach is marked, and the notice says what the row and the reach are", async () => {
		sizeRows = sized(7, 0)
		const result = await search({ service: "rows-rootless" })
		expect(tracesOf(result)).toMatchObject([{ spanCount: 7, rootless: true }])
		const text = markdown(result)
		expect(text).toContain("GET /orders (no root)")
		// Not a fact of the whole trace: the index is read an hour around the search.
		expect(text).toContain("holds no root span for within 1 hour of the searched window")
		expect(text).toContain("or the trace reaches further out")
		// An ordinary search returns the entry span that matched, not the trace's earliest span.
		expect(text).toContain("Such a row shows the entry span that matched")
		expect(text).not.toContain("earliest span stored")
		expect(text).not.toContain("never received:")
	})

	it("a trace the index has no count for shows no span count, not 0", async () => {
		sizeRows = sized(0, 0, 0)
		const result = await search({ service: "rows-uncounted" })
		expect(tracesOf(result)[0]).not.toHaveProperty("spanCount")
		expect(tracesOf(result)[0]).not.toHaveProperty("rootless")
		expect(markdown(result)).toContain("| GET /orders | 12.0ms |  | api |")
	})

	it("a store whose index cannot be read still answers the search, without counts", async () => {
		sizeReadFails = true
		const result = await search({ service: "rows-no-index" })
		expect(result.isError).not.toBe(true)
		expect(tracesOf(result)).toMatchObject([{ traceId: TRACE_ID }])
		expect(tracesOf(result)[0]).not.toHaveProperty("spanCount")
	})

	it("a span-level search reads no span counts: its rows are spans", async () => {
		await search({ service: "rows-span-level", span_name: "db.query", span_name_match: "exact" })
		expect(Arr.filter(seen, isSizeRead)).toHaveLength(0)
	})
})

describe("search_traces by span count and root state", () => {
	it("bounds and the span count sort page over the trace index, and the next page repeats them", async () => {
		wholeTraces = [wholeTrace(5_120, 0)]
		const result = await search({
			service: "size-bounds",
			min_span_count: 100,
			max_span_count: 9000,
			sort: "span_count",
			limit: 1,
		})
		expect(result.isError).not.toBe(true)
		const sql = only(Arr.filter(seen, isSizeList))
		expect(sql).toContain("sum(trace_index.SpanCount) >= 100")
		expect(sql).toContain("sum(trace_index.SpanCount) <= 9000")
		expect(sql).toContain("max(trace_index.HasRoot) = 1")
		expect(sql).toContain("ORDER BY spans DESC")
		expect(sql).toContain("'size-bounds'")
		// The whole-trace list answers alone: no entry-span search, no second index read.
		expect(Arr.filter(seen, isRootList)).toHaveLength(0)
		expect(Arr.filter(seen, isSizeRead)).toHaveLength(0)
		expect(filtersOf(result)).toMatchObject({
			service: "size-bounds",
			minSpanCount: 100,
			maxSpanCount: 9000,
			sort: "span_count",
		})
		expect(tracesOf(result)).toMatchObject([
			{ traceId: TRACE_ID, spanCount: 5_120, rootSpanName: "orders.process", durationMs: 2_400 },
		])
		const text = markdown(result)
		expect(text).toContain("Span count: at least 100, at most 9,000")
		expect(text).toContain("Sort: most spans first")
		expect(text).toContain("| 5,120 |")
		expect(text).toContain('min_span_count=100 max_span_count=9000 sort="span_count" limit=1 offset=1')
	})

	it("root=missing lists the traces with no stored root, each marked", async () => {
		wholeTraces = [wholeTrace(3, 1)]
		const result = await search({ service: "size-rootless", root: "missing" })
		const sql = only(Arr.filter(seen, isSizeList))
		expect(sql).toContain("max(trace_index.HasRoot) = 0")
		expect(filtersOf(result)).toMatchObject({ root: "missing" })
		expect(tracesOf(result)).toMatchObject([{ spanCount: 3, rootless: true }])
		const text = markdown(result)
		expect(text).toContain("Root span: none stored within 1 hour of the searched window")
		expect(text).toContain("orders.process (no root)")
		// The index-backed list does return the earliest span it holds for the trace.
		expect(text).toContain("Such a row shows the earliest span stored there")
		expect(text).not.toContain("entry span that matched")
	})

	it("an empty result says which traces the search could judge, and that a wider window adds no measures", async () => {
		const bounded = await search({ service: "size-empty-bound", min_span_count: 5 })
		expect(bounded.isError).not.toBe(true)
		expect(tracesOf(bounded)).toEqual([])
		const text = markdown(bounded)
		expect(text).toContain(
			"No traces found matching the filters among the traces the trace index holds a span count and root state for in this window.",
		)
		expect(text).toContain(
			"Traces indexed before the span count and root measures existed cannot be assessed",
		)
		expect(text).toContain("Widening the window does not add measures to them")
		expect(text).not.toContain("No traces found matching the filters in this window.")
		for (const params of [{ max_span_count: 5 }, { root: "missing" }, { sort: "span_count" }]) {
			const result = await search({ service: `size-empty-${Object.keys(params)[0]}`, ...params })
			expect(markdown(result)).toContain("among the traces the trace index holds")
		}

		// `root=any` alone lists the unmeasured traces too: its empty result is a plain one.
		const any = await search({ service: "size-empty-any", root: "any" })
		expect(markdown(any)).toContain("No traces found matching the filters in this window.")
		expect(markdown(any)).not.toContain("cannot be assessed")
	})

	it("offers a next page only at an offset the search accepts, and says to narrow at the last one", async () => {
		wholeTraces = [wholeTrace(40, 0)]
		const below = await search({ service: "size-page-below", min_span_count: 2, limit: 1, offset: 1_999 })
		expect(paginationOf(below)).toMatchObject({ hasMore: true, nextOffset: 2_000 })
		expect(markdown(below)).toContain("limit=1 offset=2000")
		expect(markdown(below)).not.toContain("More traces match than the pages reach")

		const last = await search({ service: "size-page-last", min_span_count: 2, limit: 1, offset: 2_000 })
		expect(last.isError).not.toBe(true)
		expect(paginationOf(last)).toMatchObject({ hasMore: true })
		expect(paginationOf(last)).not.toHaveProperty("nextOffset")
		const text = markdown(last)
		expect(text).not.toContain("offset=2001")
		expect(text).toContain("More traces match than the pages reach")
		expect(text).toContain("Narrow start_time/end_time or raise min_span_count")

		// The offset the old result suggested is the one the search refuses.
		const past = await search({ service: "size-page-past", min_span_count: 2, limit: 1, offset: 2_001 })
		expect(past.isError).toBe(true)
	})

	it("a page that straddles the deepest offset offers no next page either", async () => {
		wholeTraces = Arr.makeBy(20, () => wholeTrace(40, 0))
		const result = await search({
			service: "size-page-straddle",
			min_span_count: 2,
			limit: 20,
			offset: 1_990,
		})
		expect(paginationOf(result)).toMatchObject({ hasMore: true })
		expect(paginationOf(result)).not.toHaveProperty("nextOffset")
		expect(markdown(result)).not.toContain("offset=2010")
	})

	it("refuses a filter on a span, naming each one set, before any read", async () => {
		const result = await search({
			service: "size-refused",
			min_span_count: 10,
			has_error: true,
			span_name: "db.query",
		})
		expect(result.isError).toBe(true)
		expect(markdown(result)).toContain("Drop has_error, span_name")
		expect(Arr.filter(seen, isSizeList)).toHaveLength(0)
	})

	it("refuses a reversed range and a count that is not a whole number", async () => {
		const reversed = await search({ service: "size-reversed", min_span_count: 50, max_span_count: 5 })
		expect(reversed.isError).toBe(true)
		expect(markdown(reversed)).toContain("above max_span_count=5")
		const fraction = await search({ service: "size-fraction", max_span_count: 1.5 })
		expect(fraction.isError).toBe(true)
		expect(markdown(fraction)).toContain("whole number")
		expect(Arr.filter(seen, isSizeList)).toHaveLength(0)
	})

	it("narrows a window past a day to the day before its end", async () => {
		const end = TRACE_MS + 1_800_000
		await call("search_traces", {
			start_time: chTime(end - 3 * 86_400_000),
			end_time: chTime(end),
			service: "size-wide",
			min_span_count: 2,
		})
		const sql = only(Arr.filter(seen, isSizeList))
		expect(sql).toContain(`'${chTime(end - 86_400_000)}'`)
		expect(sql).not.toContain(`'${chTime(end - 3 * 86_400_000)}'`)
	})
})

describe("find_slow_traces span count", () => {
	it("each row carries the span count the index holds, blank when it holds none", async () => {
		sizeRows = sized(88, 1)
		const counted = await call("find_slow_traces", { ...window, service: "slow-counted" })
		const output = Schema.decodeUnknownSync(FindSlowTracesOutput)(counted.structuredContent)
		expect(output.traces).toMatchObject([{ traceId: TRACE_ID, spanCount: 88 }])
		expect(markdown(counted)).toContain("| 812.0ms | 88 | api |")

		sizeRows = []
		const uncounted = await call("find_slow_traces", { ...window, service: "slow-uncounted" })
		const bare = Schema.decodeUnknownSync(FindSlowTracesOutput)(uncounted.structuredContent)
		expect(bare.traces[0]).not.toHaveProperty("spanCount")
		expect(markdown(uncounted)).toContain("| 812.0ms |  | api |")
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

describe("search_traces GenAI figures", () => {
	const HOUR_MS = 3_600_000
	const genAi = {
		traceId: TRACE_ID,
		models: ["gpt-4.1-mini"],
		llmCalls: 2,
		inputTokens: 1200,
		outputTokens: 300,
		totalTokens: 1500,
		cost: 0.0412,
	}

	it("a trace that holds GenAI spans carries its model, tokens and cost", async () => {
		genAiRows = [genAi]
		const result = await search({ service: "genai-row" })
		expect(tracesOf(result)).toMatchObject([
			{ traceId: TRACE_ID, genAi: { models: ["gpt-4.1-mini"], totalTokens: 1500, cost: 0.0412 } },
		])
		// A short trace is read an hour either side of the requested window.
		const read = only(Arr.filter(seen, isGenAiRead))
		expect(read).toContain(`'${TRACE_ID}'`)
		expect(read).toContain(`'${chTime(TRACE_MS + HOUR_MS / 2 + HOUR_MS)}'`)
	})

	it("reads to the end of a trace that outlasts the window, so its late model calls count", async () => {
		rootDurationMicros = 3 * HOUR_MS * 1000
		await search({ service: "genai-long-root" })
		expect(only(Arr.filter(seen, isGenAiRead))).toContain(`'${chTime(TRACE_MS + 3 * HOUR_MS + HOUR_MS)}'`)
	})
})
