import { Number as Num, DateTime, Clock, Effect, Option, Schema, Array as Arr, Record as Rec } from "effect"
import {
	CHNumber,
	formatWarehouseDateTime,
	parseWarehouseDateTime,
	type SpanEvent,
	type SpanLink,
	type SpanScope,
} from "@maple/query-client"
import {
	MAX_TRACES_LIST_OFFSET,
	QueryEngineExecuteRequest,
	TracesListRoot,
	TracesFacetDimension,
	type AttributeFilter,
	type AttributeFilterLeaf,
} from "@maple/domain/query-engine"
import { TraceId, SpanId } from "@maple/domain"
import { isPerInstanceResourceKey } from "@maple/domain/tinybird/attribute-scopes"
import {
	DeploymentEnvironment,
	ServiceName,
	ServiceNamespace,
	SpanDetailRequest,
	SpanHierarchyRequest,
	SpanLinkedFromRequest,
	SpanName,
	TraceSpanEventsRequest,
} from "@maple/domain/http"
import type { SpanEventsBySpanId } from "@maple/ui/lib/span-event-markers"
import { MapleInternalHttp } from "./warehouse-services"
import { computeTraceTimeWindow } from "../lib/trace-time-window"
import {
	WarehouseDateTimeString,
	WarehouseTransformError,
	decodeInput,
	executeQueryEngine,
	extractAttributeValues,
	extractFacets,
	extractStats,
	runWarehouseQuery,
} from "./effect-utils"
import { getHttpInfo, type HttpInfo } from "@maple/ui/lib/http"
import type { Span, SpanNode } from "@maple/ui/lib/types"
import {
	buildSpanTree,
	dedupeBySpanId,
	parseAttributes,
	traceWallClockMs,
	transformSpan,
	type SpanHierarchyRow,
} from "@maple/ui/lib/span-tree"
import { default24hTimeRange as defaultTimeRange } from "./timeseries-utils"

const toTraceId = Schema.decodeSync(TraceId)

const ContainsMatchMode = Schema.optional(Schema.Literals(["contains"]))

const attributeFilterInputFields = {
	key: Schema.String,
	value: Schema.String,
	matchMode: Schema.optional(Schema.Literals(["contains", "has", "exists", "gt", "gte", "lt", "lte"])),
	negated: Schema.optional(Schema.Boolean),
}
const AttributeFilterLeafInput = Schema.Struct(attributeFilterInputFields)

const AttributeFilterInput = Schema.Struct({
	...attributeFilterInputFields,
	/** The other members of an `(a OR b)` where-clause group. */
	or: Schema.optional(Schema.Array(AttributeFilterLeafInput)),
})

const ListTracesInputSchema = Schema.Struct({
	limit: Schema.optional(
		Schema.Int.check(Schema.isGreaterThanOrEqualTo(1), Schema.isLessThanOrEqualTo(1000)),
	),
	// Bounded here so a deeper offset is a typed decode error, not a throw from the request constructor.
	offset: Schema.optional(
		Schema.Int.check(
			Schema.isGreaterThanOrEqualTo(0),
			Schema.isLessThanOrEqualTo(MAX_TRACES_LIST_OFFSET),
		),
	),
	/** `spanCount` is the grouped list's: it reads the trace index, over a day at most. */
	sortBy: Schema.optional(Schema.Literals(["timestamp", "durationMs", "spanCount"])),
	sortDir: Schema.optional(Schema.Literals(["asc", "desc"])),
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	// Every inclusion facet is multi-select in the sidebar, so each is an array
	// here and compiles to `IN (...)`. Ticking three services used to reach
	// ClickHouse as `= <first>`, silently dropping the other two.
	services: Schema.optional(Schema.Array(ServiceName)),
	spanNames: Schema.optional(Schema.Array(SpanName)),
	httpMethods: Schema.optional(Schema.Array(Schema.String)),
	httpStatusCodes: Schema.optional(Schema.Array(Schema.String)),
	deploymentEnvs: Schema.optional(Schema.Array(DeploymentEnvironment)),
	namespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	// Singular aliases, folded into the arrays by `oneOrMany`. A curated-route
	// widget's params bag reaches the server function verbatim (see
	// `toWidgetRequest`), so a dashboard created before this change still sends
	// `service: "api-gw"` — dropping these keys would silently stop it filtering.
	service: Schema.optional(ServiceName),
	spanName: Schema.optional(SpanName),
	httpMethod: Schema.optional(Schema.String),
	httpStatusCode: Schema.optional(Schema.String),
	deploymentEnv: Schema.optional(DeploymentEnvironment),
	namespace: Schema.optional(ServiceNamespace),
	hasError: Schema.optional(Schema.Boolean),
	minDurationMs: Schema.optional(Schema.Number),
	maxDurationMs: Schema.optional(Schema.Number),
	attributeFilters: Schema.optional(Schema.Array(AttributeFilterInput)),
	resourceAttributeFilters: Schema.optional(Schema.Array(AttributeFilterInput)),
	rootOnly: Schema.optional(Schema.Boolean),
	/**
	 * Drop noise traces from the grouped list: single-span traces whose root is
	 * not an entry-point kind (Server/Consumer) — mobile `ui.screen` breadcrumbs,
	 * orphaned client spans, SDK self-flushes. Defaults on; ignored when
	 * `rootOnly` is false (the span-level list has no trace structure to judge).
	 */
	hideNoise: Schema.optional(Schema.Boolean),
	/**
	 * Keep only traces with at least / at most this many spans (grouped list only). The warehouse
	 * applies them from the trace index, over a day at most.
	 */
	minSpanCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
	maxSpanCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
	/**
	 * Grouped list only: `missing` lists the traces whose root span was never stored, `any` lists
	 * those beside the rest. Both read the trace index and apply only the service filters.
	 */
	root: Schema.optional(TracesListRoot),
	serviceMatchMode: ContainsMatchMode,
	spanNameMatchMode: ContainsMatchMode,
	deploymentEnvMatchMode: ContainsMatchMode,
	namespaceMatchMode: ContainsMatchMode,
	excludedServices: Schema.optional(Schema.Array(ServiceName)),
	excludedSpanNames: Schema.optional(Schema.Array(SpanName)),
	excludedDeploymentEnvs: Schema.optional(Schema.Array(DeploymentEnvironment)),
	excludedNamespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	excludedHttpMethods: Schema.optional(Schema.Array(Schema.String)),
	excludedHttpStatusCodes: Schema.optional(Schema.Array(Schema.String)),
})

export type ListTracesInput = (typeof ListTracesInputSchema)["Encoded"]
type ListTracesDecoded = (typeof ListTracesInputSchema)["Type"]

const DEFAULT_LIMIT = 100
const DEFAULT_OFFSET = 0

const LIST_PROJECTED_COLUMNS = [
	// Synthetic query-engine column: opt this list into the batched
	// service_map_spans enrichment without charging every trace-list consumer.
	"services",
	"spanAttributes.http.method",
	"spanAttributes.http.request.method",
	"spanAttributes.http.route",
	"spanAttributes.http.target",
	"spanAttributes.http.status_code",
	"spanAttributes.http.response.status_code",
	"spanAttributes.http.url",
	"spanAttributes.url.full",
	"spanAttributes.url.path",
	"spanAttributes.url.template",
	"spanAttributes.maple.redacted.keys",
	"spanAttributes.server.address",
	"spanAttributes.net.peer.name",
	"spanAttributes.screen.name",
] as const

interface TraceRootSpanSummary {
	name: string
	kind: string
	statusCode: string
	attributes: Record<string, string>
	http: HttpInfo | null
}

export interface Trace {
	traceId: TraceId
	/** The span this row was built from — the root span unless `rootOnly` is off. */
	spanId: string
	isRootSpan: boolean
	startTime: string
	endTime: string
	durationMs: number
	spanCount: number
	services: string[]
	rootSpan: TraceRootSpanSummary
	rootSpanName: string
	hasError: boolean
	/** No root span is stored for the trace: `rootSpan` describes its earliest span. */
	rootless: boolean
	/** Models, tokens and cost of the trace's GenAI spans; absent on a trace that holds none. */
	genAi?: TraceGenAi | undefined
}

/** What the GenAI span index knows about a trace, as the grouped trace list ships it. */
export interface TraceGenAi {
	/** Models the trace's GenAI spans ran on, in no order. */
	models: ReadonlyArray<string>
	llmCalls: number
	/** Uncached prompt tokens. */
	inputTokens: number
	/** Visible completion tokens. */
	outputTokens: number
	/** Every bucket, cache and reasoning included. */
	totalTokens: number
	/** USD as the instrumentation priced the calls; 0 where nothing reported one. */
	cost: number
}

/** Fold the singular alias and the array spelling of a facet into one list. */
function oneOrMany<T extends string>(
	list: readonly T[] | undefined,
	scalar: T | undefined,
): readonly T[] | undefined {
	if (list !== undefined && list.length > 0) return list
	if (scalar) return [scalar]
	return undefined
}

/**
 * HTTP method / status live in `SpanAttributes`, not as filter fields, so a
 * multi-select becomes one `in` attribute filter rather than N `equals` (which
 * would AND together and match nothing). A single value stays `equals` so the
 * bloom/text index prefilters in `buildAttrFilterCondition` still apply.
 */
function httpAttributeFilter(key: string, values: readonly string[] | undefined): AttributeFilter | null {
	if (values === undefined || values.length === 0) return null
	if (values.length === 1) return { key, value: values[0], mode: "equals" }
	return { key, values: [...values], mode: "in" }
}

/** An absent match mode is equality; `exists` is a presence check and carries no value. */
function toAttributeFilterLeaf(entry: typeof AttributeFilterLeafInput.Type): AttributeFilterLeaf {
	const mode = entry.matchMode ?? "equals"
	return {
		key: entry.key,
		...(mode === "exists" ? undefined : { value: entry.value }),
		mode,
		negated: entry.negated || undefined,
	}
}

function toAttributeFilter(entry: typeof AttributeFilterInput.Type): AttributeFilter {
	const { or, ...first } = entry
	return {
		...toAttributeFilterLeaf(first),
		...(or !== undefined && or.length > 0 ? { or: Arr.map(or, toAttributeFilterLeaf) } : undefined),
	}
}

function buildAttributeFilters(input: ListTracesDecoded): AttributeFilter[] {
	const filters: AttributeFilter[] = []

	const method = httpAttributeFilter("http.method", oneOrMany(input.httpMethods, input.httpMethod))
	if (method) filters.push(method)
	const status = httpAttributeFilter(
		"http.status_code",
		oneOrMany(input.httpStatusCodes, input.httpStatusCode),
	)
	if (status) filters.push(status)
	for (const af of input.attributeFilters ?? []) filters.push(toAttributeFilter(af))
	for (const m of input.excludedHttpMethods ?? []) {
		filters.push({ key: "http.method", value: m, mode: "equals", negated: true })
	}
	for (const s of input.excludedHttpStatusCodes ?? []) {
		filters.push({ key: "http.status_code", value: s, mode: "equals", negated: true })
	}

	return filters
}

function buildResourceAttributeFilters(input: ListTracesDecoded): AttributeFilter[] {
	const filters: AttributeFilter[] = []

	for (const rf of input.resourceAttributeFilters ?? []) filters.push(toAttributeFilter(rf))

	return filters
}

const PROJECTED_ATTR_KEYS = [
	"http.method",
	"http.request.method",
	"http.route",
	"http.target",
	"http.status_code",
	"http.response.status_code",
	"http.url",
	"url.full",
	"url.path",
	"url.template",
	"maple.redacted.keys",
	"server.address",
	"net.peer.name",
	"screen.name",
] as const

const StringRecord = Schema.Record(Schema.String, Schema.String)
/** The engine ships a boolean; a raw `UInt8` flag still reads as one. */
const HasError = Schema.Union([Schema.Boolean, CHNumber])

/** A per-span row of the traces list, as the query engine ships it. */
const SpanListRow = Schema.Struct({
	traceId: Schema.String,
	timestamp: Schema.String,
	spanId: Schema.String,
	parentSpanId: Schema.optionalKey(Schema.String),
	serviceName: Schema.String,
	spanName: Schema.String,
	durationMs: CHNumber,
	statusCode: Schema.String,
	spanKind: Schema.String,
	hasError: HasError,
	services: Schema.optionalKey(Schema.Array(Schema.String)),
	spanAttributes: Schema.optionalKey(StringRecord),
})

/** A grouped row of the traces list (`groupByTrace`, one row per TraceId). */
const TraceListRow = Schema.Struct({
	traceId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	durationMs: CHNumber,
	spanCount: CHNumber,
	services: Schema.Array(Schema.String),
	rootSpanName: Schema.String,
	rootSpanKind: Schema.String,
	rootSpanStatusCode: Schema.String,
	rootSpanAttributes: StringRecord,
	hasError: HasError,
	rootless: Schema.optionalKey(HasError),
	// Absent on a trace with no GenAI span, and from an API that predates the read.
	genAi: Schema.optionalKey(
		Schema.Struct({
			models: Schema.Array(Schema.String),
			llmCalls: CHNumber,
			inputTokens: CHNumber,
			outputTokens: CHNumber,
			totalTokens: CHNumber,
			cost: CHNumber,
		}),
	),
})

const decodeSpanListRows = Schema.decodeUnknownEffect(Schema.Array(SpanListRow))
const decodeTraceListRows = Schema.decodeUnknownEffect(Schema.Array(TraceListRow))

function transformSpanListRow(row: typeof SpanListRow.Type): Trace {
	const spanAttrs = row.spanAttributes ?? {}
	const rootSpanAttributes: Record<string, string> = {}
	for (const key of PROJECTED_ATTR_KEYS) {
		if (spanAttrs[key]) rootSpanAttributes[key] = spanAttrs[key]
	}
	const services = row.services
		? Array.from(new Set(Arr.filter(row.services, (name) => name !== "")))
		: row.serviceName
			? [row.serviceName]
			: []
	return {
		traceId: toTraceId(row.traceId),
		spanId: row.spanId,
		isRootSpan: !row.parentSpanId,
		startTime: row.timestamp,
		endTime: row.timestamp,
		durationMs: row.durationMs,
		spanCount: 1,
		services,
		rootSpan: {
			name: row.spanName,
			kind: row.spanKind,
			statusCode: row.statusCode,
			attributes: rootSpanAttributes,
			http: getHttpInfo({
				spanName: row.spanName,
				spanAttributes: rootSpanAttributes,
				spanKind: row.spanKind,
			}),
		},
		rootSpanName: row.spanName,
		hasError: row.hasError === true || row.hasError === 1,
		rootless: false,
	}
}

function transformTraceListRow(row: typeof TraceListRow.Type): Trace {
	const rootSpanAttributes: Record<string, string> = {}
	for (const [key, value] of Rec.toEntries(row.rootSpanAttributes)) {
		if (value.length > 0) rootSpanAttributes[key] = value
	}
	return {
		traceId: toTraceId(row.traceId),
		// Grouped rows are whole traces — there is no single span to deep-link.
		spanId: "",
		isRootSpan: true,
		startTime: row.startTime,
		endTime: row.endTime,
		durationMs: row.durationMs,
		spanCount: row.spanCount,
		services: Arr.filter(row.services, (name) => name !== ""),
		rootSpan: {
			name: row.rootSpanName,
			kind: row.rootSpanKind,
			statusCode: row.rootSpanStatusCode,
			attributes: rootSpanAttributes,
			http: getHttpInfo({
				spanName: row.rootSpanName,
				spanAttributes: rootSpanAttributes,
				spanKind: row.rootSpanKind,
			}),
		},
		rootSpanName: row.rootSpanName,
		hasError: row.hasError === true || row.hasError === 1,
		rootless: row.rootless === true || row.rootless === 1,
		...Option.match(Option.fromUndefinedOr(row.genAi), {
			onNone: () => undefined,
			onSome: (genAi) => ({ genAi }),
		}),
	}
}

const ENTRY_POINT_KINDS = new Set(["Server", "Consumer"])

/**
 * A single-span trace whose root is not an entry point carries no structure and
 * no request identity — mobile `ui.screen` breadcrumbs, orphaned client spans,
 * SDK self-flush spans. Single-span SERVER traces stay: an inbound request with
 * no children is thin but real.
 */
function isNoiseTrace(trace: Trace): boolean {
	return trace.spanCount <= 1 && !ENTRY_POINT_KINDS.has(trace.rootSpan.kind)
}

export function listTraces({ data }: { data: ListTracesInput }) {
	return listTracesEffect({ data })
}

const listTracesEffect = Effect.fn("QueryEngine.listTraces")(function* ({ data }: { data: ListTracesInput }) {
	const input = yield* decodeInput(ListTracesInputSchema, data ?? {}, "listTraces")
	const limit = input.limit ?? DEFAULT_LIMIT
	const offset = input.offset ?? DEFAULT_OFFSET

	const attributeFilters = buildAttributeFilters(input)
	const resourceAttributeFilters = buildResourceAttributeFilters(input)

	const matchModes: Record<string, string> = {}
	if (input.serviceMatchMode === "contains") matchModes.serviceName = "contains"
	if (input.spanNameMatchMode === "contains") matchModes.spanName = "contains"
	if (input.deploymentEnvMatchMode === "contains") matchModes.deploymentEnv = "contains"
	if (input.namespaceMatchMode === "contains") matchModes.serviceNamespace = "contains"

	const rootOnly = input.rootOnly ?? true
	// The trace-grouped list only lists true roots; `rootOnly: false` is the
	// explicit opt-out into the legacy per-span list (Datadog's "all spans" view).
	const groupByTrace = rootOnly
	// A trace listed for its missing root is often one orphaned span: the noise filter would hide
	// the very rows that were asked for.
	const listsRootless = groupByTrace && (input.root === "missing" || input.root === "any")
	const hideNoise = groupByTrace && !listsRootless && (input.hideNoise ?? true)

	if (input.services !== undefined && input.services.length > 0)
		yield* Effect.annotateCurrentSpan("services", Arr.join(input.services, ","))
	yield* Effect.annotateCurrentSpan("rootOnly", rootOnly)
	yield* Effect.annotateCurrentSpan("groupByTrace", groupByTrace)
	yield* Effect.annotateCurrentSpan("limit", limit)

	const request = new QueryEngineExecuteRequest({
		startTime: input.startTime ?? "2020-01-01 00:00:00",
		endTime: input.endTime ?? "2099-12-31 23:59:59",
		query: {
			kind: "list" as const,
			source: "traces" as const,
			groupByTrace,
			limit,
			offset,
			// The per-span list has no trace to count: it keeps its own order.
			sortBy: groupByTrace || input.sortBy !== "spanCount" ? input.sortBy : undefined,
			sortDir: input.sortDir,
			...(groupByTrace
				? { root: input.root, minSpanCount: input.minSpanCount, maxSpanCount: input.maxSpanCount }
				: undefined),
			// Only project the span attributes the list UI actually renders
			// (via transformSpanListRow → getHttpInfo). Avoids reading the full
			// SpanAttributes / ResourceAttributes maps — large win on wide traces.
			// The grouped path ignores this and ships its own fixed projection.
			columns: LIST_PROJECTED_COLUMNS,
			filters: {
				serviceNames: oneOrMany(input.services, input.service),
				spanNames: oneOrMany(input.spanNames, input.spanName),
				rootSpansOnly: rootOnly,
				errorsOnly: input.hasError,
				environments: oneOrMany(input.deploymentEnvs, input.deploymentEnv),
				namespaces: oneOrMany(input.namespaces, input.namespace),
				minDurationMs: input.minDurationMs,
				maxDurationMs: input.maxDurationMs,
				matchModes: Rec.keys(matchModes).length > 0 ? matchModes : undefined,
				attributeFilters: attributeFilters.length > 0 ? attributeFilters : undefined,
				resourceAttributeFilters:
					resourceAttributeFilters.length > 0 ? resourceAttributeFilters : undefined,
				excludedServiceNames:
					input.excludedServices !== undefined && input.excludedServices.length > 0
						? input.excludedServices
						: undefined,
				excludedSpanNames:
					input.excludedSpanNames !== undefined && input.excludedSpanNames.length > 0
						? input.excludedSpanNames
						: undefined,
				excludedEnvironments:
					input.excludedDeploymentEnvs !== undefined && input.excludedDeploymentEnvs.length > 0
						? input.excludedDeploymentEnvs
						: undefined,
				excludedNamespaces:
					input.excludedNamespaces !== undefined && input.excludedNamespaces.length > 0
						? input.excludedNamespaces
						: undefined,
			},
		},
	})

	const response = yield* executeQueryEngine("queryEngine.listTraces", request)

	if (response.result.kind !== "list") {
		return yield* new WarehouseTransformError({
			operation: "queryEngine.listTraces",
			message: `Unexpected result kind from query engine: ${response.result.kind}`,
		})
	}

	const toTransformError = (cause: Schema.SchemaError) =>
		new WarehouseTransformError({ operation: "queryEngine.listTraces", message: cause.message, cause })
	const scanned = yield* groupByTrace
		? decodeTraceListRows(response.result.data).pipe(
				Effect.mapBoth({
					onFailure: toTransformError,
					onSuccess: (rows) => Arr.map(rows, transformTraceListRow),
				}),
			)
		: decodeSpanListRows(response.result.data).pipe(
				Effect.mapBoth({
					onFailure: toTransformError,
					onSuccess: (rows) => Arr.map(rows, transformSpanListRow),
				}),
			)

	const traces = hideNoise ? Arr.filter(scanned, (trace) => !isNoiseTrace(trace)) : scanned

	return {
		data: traces,
		meta: {
			limit,
			offset,
			scannedCount: scanned.length,
			hiddenCount: Num.subtract(scanned.length, traces.length),
		},
	}
})

// Canonical Span/SpanNode shapes live in @maple/ui so the shared trace
// components can consume them; re-export here so existing
// `@/api/warehouse/traces` importers keep working unchanged.
export type { Span, SpanNode } from "@maple/ui/lib/types"

export interface SpanHierarchyResponse {
	traceId: TraceId
	spans: Span[]
	rootSpans: SpanNode[]
	totalDurationMs: number
	/** Earliest span start — anchors every position-in-trace bar. Absent when the
	 *  trace returned no spans. */
	traceStartTime: string | undefined
	/** True when the trace stores more spans than `spans` holds (the 5,000 span cap). */
	truncated: boolean
	/** Span rows stored in the window read. Absent when a truncated trace could not be counted. */
	// Also absent from an API that predates `truncated`, which cuts at the cap silently.
	totalSpanCount: number | undefined
}

const GetSpanHierarchyInputSchema = Schema.Struct({
	traceId: TraceId,
	spanId: Schema.optional(SpanId),
	/**
	 * Any timestamp from the trace (e.g. parent log/span). When provided, the
	 * query is bounded to a ±1h window around this so ClickHouse can prune
	 * partitions instead of scanning full retention.
	 */
	timestamp: Schema.optional(Schema.String),
})

export type GetSpanHierarchyInput = typeof GetSpanHierarchyInputSchema.Type

export function getSpanHierarchy({ data }: { data: GetSpanHierarchyInput }) {
	return getSpanHierarchyEffect({ data })
}

/** The earliest span's `startTime` as written, each start parsed once. */
export const earliestStartTime = (spans: ReadonlyArray<Pick<Span, "startTime">>): string | undefined =>
	Arr.reduce(
		spans,
		{ startTime: undefined, epochMs: Number.POSITIVE_INFINITY },
		(earliest: { startTime: string | undefined; epochMs: number }, span) => {
			const epochMs =
				Option.getOrUndefined(DateTime.make(span.startTime))?.epochMilliseconds ?? Number.NaN
			return earliest.startTime === undefined || epochMs < earliest.epochMs
				? { startTime: span.startTime, epochMs }
				: earliest
		},
	).startTime

const getSpanHierarchyEffect = Effect.fn("QueryEngine.getSpanHierarchy")(function* ({
	data,
}: {
	data: GetSpanHierarchyInput
}) {
	const input = yield* decodeInput(GetSpanHierarchyInputSchema, data, "getSpanHierarchy")

	yield* Effect.annotateCurrentSpan("traceId", input.traceId)
	if (input.spanId) yield* Effect.annotateCurrentSpan("spanId", input.spanId)

	const range = computeTraceTimeWindow(input.timestamp)

	const result = yield* runWarehouseQuery("spanHierarchy", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.spanHierarchy({
				payload: new SpanHierarchyRequest({
					traceId: input.traceId,
					spanId: input.spanId,
					...(range && { startTime: range.startTime, endTime: range.endTime }),
				}),
			})
		}),
	)

	// A 5k-span trace is a long build: yield between phases so the scheduler can slice it.
	yield* Effect.yieldNow
	const spans = dedupeBySpanId(Arr.map(result.data, (raw) => transformSpan(raw as SpanHierarchyRow)))
	yield* Effect.yieldNow
	const rootSpans = buildSpanTree(spans)
	yield* Effect.yieldNow
	const totalDurationMs = traceWallClockMs(spans)
	const traceStartTime = earliestStartTime(spans)

	const truncated = result.truncated ?? false
	return {
		traceId: input.traceId,
		spans,
		rootSpans,
		totalDurationMs,
		traceStartTime,
		truncated,
		// The API's stored-row count on both sides of the cap; an older API sends neither field.
		totalSpanCount: result.truncated === undefined ? undefined : result.totalSpanCount,
	} satisfies SpanHierarchyResponse
})

// Span detail — full attribute maps for a single span, loaded on demand.
// The hierarchy query intentionally returns only trimmed maps (the keys the
// tree views render); the detail panel fetches the full maps lazily for the
// one selected span.

const GetSpanDetailInputSchema = Schema.Struct({
	traceId: TraceId,
	spanId: SpanId,
	/** Any timestamp inside the trace — narrows the partition scan to ±1h. */
	timestamp: Schema.optional(Schema.String),
})

export type GetSpanDetailInput = typeof GetSpanDetailInputSchema.Type

export interface SpanDetailResult {
	spanAttributes: Record<string, string>
	resourceAttributes: Record<string, string>
	events: ReadonlyArray<SpanEvent>
	links: ReadonlyArray<SpanLink>
	/** The instrumentation scope; absent when the span was not found. */
	scope: SpanScope | undefined
	/** W3C `tracestate` of the span's own context. */
	traceState: string | undefined
	/** How many population spans the stored row stands for; 1 when unsampled. */
	sampleRate: number | undefined
	resourceSchemaUrl: string | undefined
	/** OTLP span `flags`; `null` where the row predates the column. */
	flags: number | null
	/** What the SDK dropped at its limits; `null` is unknown, 0 is nothing. */
	droppedAttributesCount: number | null
	droppedEventsCount: number | null
	droppedLinksCount: number | null
}

export function getSpanDetail({ data }: { data: GetSpanDetailInput }) {
	return getSpanDetailEffect({ data })
}

const getSpanDetailEffect = Effect.fn("QueryEngine.getSpanDetail")(function* ({
	data,
}: {
	data: GetSpanDetailInput
}) {
	const input = yield* decodeInput(GetSpanDetailInputSchema, data, "getSpanDetail")

	yield* Effect.annotateCurrentSpan("traceId", input.traceId)
	yield* Effect.annotateCurrentSpan("spanId", input.spanId)

	const range = computeTraceTimeWindow(input.timestamp)

	const result = yield* runWarehouseQuery("spanDetail", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.spanDetail({
				payload: new SpanDetailRequest({
					traceId: input.traceId,
					spanId: input.spanId,
					...(range && { startTime: range.startTime, endTime: range.endTime }),
				}),
			})
		}),
	)

	return {
		spanAttributes: parseAttributes(result.data?.spanAttributes),
		resourceAttributes: parseAttributes(result.data?.resourceAttributes),
		events: result.data?.events ?? [],
		links: result.data?.links ?? [],
		scope: result.data?.scope,
		traceState: result.data?.traceState,
		sampleRate: result.data?.sampleRate,
		resourceSchemaUrl: result.data?.resourceSchemaUrl,
		flags: result.data?.flags ?? null,
		droppedAttributesCount: result.data?.droppedAttributesCount ?? null,
		droppedEventsCount: result.data?.droppedEventsCount ?? null,
		droppedLinksCount: result.data?.droppedLinksCount ?? null,
	} satisfies SpanDetailResult
})

// Linked from: the spans, in this trace or another, whose links name one span. The reverse of
// the `links` a span detail read returns, answered from the `span_links` locator.

const GetSpanLinkedFromInputSchema = Schema.Struct({
	traceId: TraceId,
	spanId: SpanId,
	/** The linked span's start: a link is recorded by a span that starts around or after it. */
	timestamp: Schema.String,
})

export type GetSpanLinkedFromInput = typeof GetSpanLinkedFromInputSchema.Type

export interface LinkingSpan {
	traceId: string
	spanId: string
	serviceName: string
	spanName: string
	spanKind: string
	/** ISO-8601 UTC: when the linking span started. */
	startTime: string
}

export interface SpanLinkedFromResult {
	spans: ReadonlyArray<LinkingSpan>
	/** More spans link here than `spans` holds. */
	truncated: boolean
}

const LINKED_FROM_PAD_MS = Num.multiply(Num.multiply(60, 60), 1000)

/** From an hour before the linked span (clock skew) to an hour past now (a clock that runs ahead). */
export const linkedFromWindow = (spanStartMs: number, nowMs: number) => ({
	startTime: formatWarehouseDateTime(Num.subtract(spanStartMs, LINKED_FROM_PAD_MS)),
	endTime: formatWarehouseDateTime(Num.sum(nowMs, LINKED_FROM_PAD_MS)),
})

export function getSpanLinkedFrom({ data }: { data: GetSpanLinkedFromInput }) {
	return getSpanLinkedFromEffect({ data })
}

const getSpanLinkedFromEffect = Effect.fn("QueryEngine.getSpanLinkedFrom")(function* ({
	data,
}: {
	data: GetSpanLinkedFromInput
}) {
	const input = yield* decodeInput(GetSpanLinkedFromInputSchema, data, "getSpanLinkedFrom")
	yield* Effect.annotateCurrentSpan("traceId", input.traceId)
	yield* Effect.annotateCurrentSpan("spanId", input.spanId)

	const none: SpanLinkedFromResult = { spans: [], truncated: false }
	// The span's start is ISO in the trace tree and warehouse-shaped in a list row.
	const spanStartMs = parseWarehouseDateTime(input.timestamp)
	if (Number.isNaN(spanStartMs)) return none
	const nowMs = yield* Clock.currentTimeMillis

	const result = yield* runWarehouseQuery("spanLinkedFrom", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.spanLinkedFrom({
				payload: new SpanLinkedFromRequest({
					traceId: input.traceId,
					spanId: input.spanId,
					...linkedFromWindow(spanStartMs, nowMs),
				}),
			})
		}),
	)

	return { spans: result.data, truncated: result.truncated } satisfies SpanLinkedFromResult
})

interface FacetItem {
	name: string
	count: number
}

interface TracesFacets {
	services: FacetItem[]
	spanNames: FacetItem[]
	httpMethods: FacetItem[]
	httpStatusCodes: FacetItem[]
	deploymentEnvs: FacetItem[]
	namespaces: FacetItem[]
	errorCount: number
	durationStats: {
		minDurationMs: number
		maxDurationMs: number
		p50DurationMs: number
		p95DurationMs: number
	}
}

const GetTracesFacetsInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	services: Schema.optional(Schema.Array(ServiceName)),
	spanNames: Schema.optional(Schema.Array(SpanName)),
	httpMethods: Schema.optional(Schema.Array(Schema.String)),
	httpStatusCodes: Schema.optional(Schema.Array(Schema.String)),
	deploymentEnvs: Schema.optional(Schema.Array(DeploymentEnvironment)),
	namespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	// Singular aliases, folded into the arrays by `oneOrMany`. A curated-route
	// widget's params bag reaches the server function verbatim (see
	// `toWidgetRequest`), so a dashboard created before this change still sends
	// `service: "api-gw"` — dropping these keys would silently stop it filtering.
	service: Schema.optional(ServiceName),
	spanName: Schema.optional(SpanName),
	httpMethod: Schema.optional(Schema.String),
	httpStatusCode: Schema.optional(Schema.String),
	deploymentEnv: Schema.optional(DeploymentEnvironment),
	namespace: Schema.optional(ServiceNamespace),
	hasError: Schema.optional(Schema.Boolean),
	minDurationMs: Schema.optional(Schema.Number),
	maxDurationMs: Schema.optional(Schema.Number),
	attributeFilters: Schema.optional(Schema.Array(AttributeFilterInput)),
	resourceAttributeFilters: Schema.optional(Schema.Array(AttributeFilterInput)),
	serviceMatchMode: ContainsMatchMode,
	spanNameMatchMode: ContainsMatchMode,
	deploymentEnvMatchMode: ContainsMatchMode,
	namespaceMatchMode: ContainsMatchMode,
})

export type GetTracesFacetsInput = (typeof GetTracesFacetsInputSchema)["Encoded"]
type GetTracesFacetsDecoded = (typeof GetTracesFacetsInputSchema)["Type"]

function buildTracesFiltersFromInput(input: GetTracesFacetsDecoded) {
	const attributeFilters = buildAttributeFilters(input)
	const resourceAttributeFilters = buildResourceAttributeFilters(input)
	const matchModes: Record<string, string> = {}
	if (input.serviceMatchMode === "contains") matchModes.serviceName = "contains"
	if (input.spanNameMatchMode === "contains") matchModes.spanName = "contains"
	if (input.deploymentEnvMatchMode === "contains") matchModes.deploymentEnv = "contains"
	if (input.namespaceMatchMode === "contains") matchModes.serviceNamespace = "contains"

	return {
		serviceNames: oneOrMany(input.services, input.service),
		spanNames: oneOrMany(input.spanNames, input.spanName),
		errorsOnly: input.hasError,
		minDurationMs: input.minDurationMs,
		maxDurationMs: input.maxDurationMs,
		environments: oneOrMany(input.deploymentEnvs, input.deploymentEnv),
		namespaces: oneOrMany(input.namespaces, input.namespace),
		matchModes: Rec.keys(matchModes).length > 0 ? matchModes : undefined,
		attributeFilters: attributeFilters.length > 0 ? attributeFilters : undefined,
		resourceAttributeFilters: resourceAttributeFilters.length > 0 ? resourceAttributeFilters : undefined,
	}
}

export function getTracesFacets({ data }: { data: GetTracesFacetsInput }) {
	return getTracesFacetsEffect({ data })
}

const getTracesFacetsEffect = Effect.fn("QueryEngine.getTracesFacets")(function* ({
	data,
}: {
	data: GetTracesFacetsInput
}) {
	const input = yield* decodeInput(GetTracesFacetsInputSchema, data ?? {}, "getTracesFacets")

	if (input.services !== undefined && input.services.length > 0)
		yield* Effect.annotateCurrentSpan("services", Arr.join(input.services, ","))

	const filters = buildTracesFiltersFromInput(input)
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const startTime = input.startTime ?? fallback.startTime
	const endTime = input.endTime ?? fallback.endTime

	const [facetsResponse, statsResponse] = yield* Effect.all(
		[
			executeQueryEngine(
				"queryEngine.getTracesFacets",
				new QueryEngineExecuteRequest({
					startTime,
					endTime,
					query: { kind: "facets" as const, source: "traces" as const, filters },
				}),
			),
			executeQueryEngine(
				"queryEngine.getTracesDurationStats",
				new QueryEngineExecuteRequest({
					startTime,
					endTime,
					query: { kind: "stats" as const, source: "traces" as const, filters },
				}),
			),
		],
		{ concurrency: "unbounded" },
	)

	const facetsData = extractFacets(facetsResponse)
	const statsData = extractStats(statsResponse)

	const toItem = (row: { name: string; count: number }): FacetItem => ({
		name: row.name,
		count: row.count,
	})
	const byType = (type: string) =>
		Arr.map(
			Arr.filter(facetsData, (r) => r.facetType === type),
			toItem,
		)
	const errorRow = Arr.findFirst(facetsData, (r) => r.facetType === "errorCount")

	return {
		data: {
			services: byType("service"),
			spanNames: byType("spanName"),
			httpMethods: byType("httpMethod"),
			httpStatusCodes: byType("httpStatus"),
			deploymentEnvs: byType("deploymentEnv"),
			namespaces: byType("serviceNamespace"),
			errorCount: Option.match(errorRow, { onNone: () => 0, onSome: (row) => Number(row.count) }),
			durationStats: statsData,
		} satisfies TracesFacets,
	}
})

// Trace span events — event times and names for every span, drawn as markers on
// the timeline bars. A separate request so the hierarchy never waits on `traces`.

/** Slack around the trace's own span window for sub-second rounding and late events. */
const TRACE_EVENTS_SLACK_MS = 1_000

const GetTraceSpanEventsInputSchema = Schema.Struct({
	traceId: TraceId,
	/** Earliest span start (`SpanHierarchyResponse.traceStartTime`). */
	traceStartTime: Schema.String,
	totalDurationMs: Schema.Number,
})

export type GetTraceSpanEventsInput = typeof GetTraceSpanEventsInputSchema.Type

export function getTraceSpanEvents({ data }: { data: GetTraceSpanEventsInput }) {
	return getTraceSpanEventsEffect({ data })
}

const getTraceSpanEventsEffect = Effect.fn("QueryEngine.getTraceSpanEvents")(function* ({
	data,
}: {
	data: GetTraceSpanEventsInput
}) {
	const input = yield* decodeInput(GetTraceSpanEventsInputSchema, data, "getTraceSpanEvents")
	yield* Effect.annotateCurrentSpan("traceId", input.traceId)

	const startMs = Date.parse(input.traceStartTime)
	if (Number.isNaN(startMs)) return new Map() satisfies SpanEventsBySpanId

	const result = yield* runWarehouseQuery("traceSpanEvents", () =>
		Effect.gen(function* () {
			const client = yield* MapleInternalHttp
			return yield* client.queryEngine.traceSpanEvents({
				payload: new TraceSpanEventsRequest({
					traceId: input.traceId,
					startTime: formatWarehouseDateTime(Num.subtract(startMs, TRACE_EVENTS_SLACK_MS)),
					endTime: formatWarehouseDateTime(
						Num.sum(Num.sum(startMs, input.totalDurationMs), TRACE_EVENTS_SLACK_MS),
					),
				}),
			})
		}),
	)

	return new Map(Arr.map(result.data, (row) => [row.spanId, row.events])) satisfies SpanEventsBySpanId
})

// Single facet list for dashboard variables: compiles only the requested UNION
// branch server-side and skips the duration-stats companion query, instead of
// the full multi-facet scan `getTracesFacets` runs for the traces sidebar.
const GetTracesFacetValuesInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	facet: TracesFacetDimension,
})

export type GetTracesFacetValuesInput = (typeof GetTracesFacetValuesInputSchema)["Encoded"]

export function getTracesFacetValues({ data }: { data: GetTracesFacetValuesInput }) {
	return getTracesFacetValuesEffect({ data })
}

const getTracesFacetValuesEffect = Effect.fn("QueryEngine.getTracesFacetValues")(function* ({
	data,
}: {
	data: GetTracesFacetValuesInput
}) {
	const input = yield* decodeInput(GetTracesFacetValuesInputSchema, data ?? {}, "getTracesFacetValues")

	yield* Effect.annotateCurrentSpan("facet", input.facet)

	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const response = yield* executeQueryEngine(
		"queryEngine.getTracesFacetValues",
		new QueryEngineExecuteRequest({
			startTime: input.startTime ?? fallback.startTime,
			endTime: input.endTime ?? fallback.endTime,
			query: { kind: "facets" as const, source: "traces" as const, facet: input.facet },
		}),
	)

	return {
		data: Arr.map(
			Arr.filter(extractFacets(response), (row) => row.facetType === input.facet),
			(row): FacetItem => ({ name: row.name, count: Number(row.count) }),
		),
	}
})

export function getTracesDurationStats({ data }: { data: GetTracesFacetsInput }) {
	return getTracesDurationStatsEffect({ data })
}

const getTracesDurationStatsEffect = Effect.fn("QueryEngine.getTracesDurationStats")(function* ({
	data,
}: {
	data: GetTracesFacetsInput
}) {
	const input = yield* decodeInput(GetTracesFacetsInputSchema, data ?? {}, "getTracesDurationStats")
	const filters = buildTracesFiltersFromInput(input)
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)

	const response = yield* executeQueryEngine(
		"queryEngine.getTracesDurationStats",
		new QueryEngineExecuteRequest({
			startTime: input.startTime ?? fallback.startTime,
			endTime: input.endTime ?? fallback.endTime,
			query: { kind: "stats" as const, source: "traces" as const, filters },
		}),
	)

	return {
		data: [extractStats(response)],
	}
})

const GetSpanAttributeKeysInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
})

export type GetSpanAttributeKeysInput = typeof GetSpanAttributeKeysInputSchema.Type

export function getSpanAttributeKeys({ data }: { data: GetSpanAttributeKeysInput }) {
	return getSpanAttributeKeysEffect({ data })
}

const getSpanAttributeKeysEffect = Effect.fn("QueryEngine.getSpanAttributeKeys")(function* ({
	data,
}: {
	data: GetSpanAttributeKeysInput
}) {
	const input = yield* decodeInput(GetSpanAttributeKeysInputSchema, data ?? {}, "getSpanAttributeKeys")
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const request = new QueryEngineExecuteRequest({
		startTime: input.startTime ?? fallback.startTime,
		endTime: input.endTime ?? fallback.endTime,
		query: { kind: "attributeKeys" as const, source: "traces" as const, scope: "span" as const },
	})
	const response = yield* executeQueryEngine("queryEngine.getSpanAttributeKeys", request)
	const result = response.result
	if (result.kind !== "attributeKeys") return { data: [] }

	return {
		data: Arr.map(result.data, (row) => ({
			attributeKey: row.key,
			usageCount: Number(row.count),
		})),
	}
})

const GetSpanAttributeValuesInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	attributeKey: Schema.String,
})

export type GetSpanAttributeValuesInput = typeof GetSpanAttributeValuesInputSchema.Type

export function getSpanAttributeValues({ data }: { data: GetSpanAttributeValuesInput }) {
	return getSpanAttributeValuesEffect({ data })
}

const getSpanAttributeValuesEffect = Effect.fn("QueryEngine.getSpanAttributeValues")(function* ({
	data,
}: {
	data: GetSpanAttributeValuesInput
}) {
	const input = yield* decodeInput(GetSpanAttributeValuesInputSchema, data ?? {}, "getSpanAttributeValues")

	yield* Effect.annotateCurrentSpan("attributeKey", input.attributeKey)

	if (!input.attributeKey) {
		return { data: [] }
	}

	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const response = yield* executeQueryEngine(
		"queryEngine.getSpanAttributeValues",
		new QueryEngineExecuteRequest({
			startTime: input.startTime ?? fallback.startTime,
			endTime: input.endTime ?? fallback.endTime,
			query: {
				kind: "attributeValues" as const,
				source: "traces" as const,
				scope: "span" as const,
				attributeKey: input.attributeKey,
			},
		}),
	)

	return {
		data: Arr.map(extractAttributeValues(response), (row) => ({
			attributeValue: row.value,
			usageCount: Number(row.count),
		})),
	}
})

/** The signal whose rows' resources are listed: a log's resource keys are not a span's. */
const ResourceSignalSchema = Schema.Literals(["traces", "logs", "metrics"])

const GetResourceAttributeKeysInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	/** Traces when absent. */
	source: Schema.optional(ResourceSignalSchema),
})

export type GetResourceAttributeKeysInput = typeof GetResourceAttributeKeysInputSchema.Type

export function getResourceAttributeKeys({ data }: { data: GetResourceAttributeKeysInput }) {
	return getResourceAttributeKeysEffect({ data })
}

const getResourceAttributeKeysEffect = Effect.fn("QueryEngine.getResourceAttributeKeys")(function* ({
	data,
}: {
	data: GetResourceAttributeKeysInput
}) {
	const input = yield* decodeInput(
		GetResourceAttributeKeysInputSchema,
		data ?? {},
		"getResourceAttributeKeys",
	)
	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const request = new QueryEngineExecuteRequest({
		startTime: input.startTime ?? fallback.startTime,
		endTime: input.endTime ?? fallback.endTime,
		query: {
			kind: "attributeKeys" as const,
			source: input.source ?? ("traces" as const),
			scope: "resource" as const,
		},
	})
	const response = yield* executeQueryEngine("queryEngine.getResourceAttributeKeys", request)
	const result = response.result
	if (result.kind !== "attributeKeys") return { data: [] }

	return {
		data: Arr.map(result.data, (row) => ({
			attributeKey: row.key,
			usageCount: Number(row.count),
		})),
	}
})

const GetResourceAttributeValuesInputSchema = Schema.Struct({
	startTime: Schema.optional(WarehouseDateTimeString),
	endTime: Schema.optional(WarehouseDateTimeString),
	attributeKey: Schema.String,
	/** Traces when absent. */
	source: Schema.optional(ResourceSignalSchema),
})

export type GetResourceAttributeValuesInput = typeof GetResourceAttributeValuesInputSchema.Type

export function getResourceAttributeValues({ data }: { data: GetResourceAttributeValuesInput }) {
	return getResourceAttributeValuesEffect({ data })
}

const getResourceAttributeValuesEffect = Effect.fn("QueryEngine.getResourceAttributeValues")(function* ({
	data,
}: {
	data: GetResourceAttributeValuesInput
}) {
	const input = yield* decodeInput(
		GetResourceAttributeValuesInputSchema,
		data ?? {},
		"getResourceAttributeValues",
	)

	yield* Effect.annotateCurrentSpan("attributeKey", input.attributeKey)

	if (!input.attributeKey) {
		return { data: [] }
	}

	// The log and metric resource rollups hold no value of a per-instance key (a pod's name): these
	// suggestions come from the trace-fed one, as every signal's did before those rollups.
	const source = isPerInstanceResourceKey(input.attributeKey) ? "traces" : (input.source ?? "traces")

	const now = yield* Clock.currentTimeMillis
	const fallback = defaultTimeRange(now)
	const response = yield* executeQueryEngine(
		"queryEngine.getResourceAttributeValues",
		new QueryEngineExecuteRequest({
			startTime: input.startTime ?? fallback.startTime,
			endTime: input.endTime ?? fallback.endTime,
			query: {
				kind: "attributeValues" as const,
				source,
				scope: "resource" as const,
				attributeKey: input.attributeKey,
			},
		}),
	)

	return {
		data: Arr.map(extractAttributeValues(response), (row) => ({
			attributeValue: row.value,
			usageCount: Number(row.count),
		})),
	}
})
