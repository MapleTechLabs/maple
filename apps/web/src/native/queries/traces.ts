// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The traces pages' reads: the list (facets, paged rows), the advanced filter's span attribute
 * keys, and one trace (its hierarchy, span events, log count, product events and replay). Each
 * warehouse read goes through `ReadCache` under the key the Foldkit traces pages built, so a
 * hovered link and the investigation chips share it.
 */
import { Command, Query } from "@effect/ui"
import { TraceId } from "@maple/domain"
import { MAX_TRACES_LIST_OFFSET } from "@maple/domain/query-engine"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SpanEvents, TraceData } from "@maple/views/traces/trace-data"
import { getLogsCount } from "@maple/web-data/warehouse/logs"
import { getProductEventsForTrace } from "@maple/web-data/warehouse/product-events"
import { getReplaysForTrace } from "@maple/web-data/warehouse/replays"
import {
	getSpanHierarchy,
	getTracesFacets,
	getTraceSpanEvents,
	listTraces,
	type ListTracesInput,
	type Trace,
} from "@maple/web-data/warehouse/traces"
import { Array as Arr, Clock, Effect, Option, Record as Rec, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { TracesSearch } from "../../route/search"
import { autocompleteLookup, LookupNames } from "../../page/kit/autocomplete-lookups"
import { cachedRead } from "./define"
import { LogsWindowArgs, ResolvedLogsWindow } from "./logs-list"
import { warehouseRead } from "./warehouse"

/** Every traces read; Reload and Try again invalidate it. */
export const TracesTag = Query.Tag("traces")

// --- the list ------------------------------------------------------------------------------------

/** The URL's range against the clock: snapped on entry, read up to now on each Reload. */
export class ResolveTracesWindow extends Query.Service<ResolveTracesWindow>()("maple/ResolveTracesWindow", {
	args: LogsWindowArgs,
	success: ResolvedLogsWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, timeZone, snap: refreshVersion === 0 },
				nowMs,
			),
			nowMs,
		})),
	)
}

const FacetItem = Schema.Struct({ name: Schema.String, count: Schema.Number })

/** `TracesFacets` (`@maple/web-data/warehouse/traces`). */
export const TracesFacets = Schema.Struct({
	services: Schema.Array(FacetItem),
	spanNames: Schema.Array(FacetItem),
	httpMethods: Schema.Array(FacetItem),
	httpStatusCodes: Schema.Array(FacetItem),
	deploymentEnvs: Schema.Array(FacetItem),
	namespaces: Schema.Array(FacetItem),
	errorCount: Schema.Number,
	durationStats: Schema.Struct({
		minDurationMs: Schema.Number,
		maxDurationMs: Schema.Number,
		p50DurationMs: Schema.Number,
		p95DurationMs: Schema.Number,
	}),
})
export type TracesFacets = typeof TracesFacets.Type

/** The `Trace` fields a list row reads. */
export const TraceRow = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	isRootSpan: Schema.Boolean,
	startTime: Schema.String,
	durationMs: Schema.Number,
	spanCount: Schema.Number,
	services: Schema.Array(Schema.String),
	rootSpanName: Schema.String,
	rootName: Schema.String,
	rootKind: Schema.String,
	rootAttributes: Schema.Record(Schema.String, Schema.String),
	httpStatusCode: Schema.NullOr(Schema.Number),
	hasError: Schema.Boolean,
})
export type TraceRow = typeof TraceRow.Type

/** One `listTraces` page: rows kept, and what the warehouse page scanned before the noise filter. */
export const TracesPage = Schema.Struct({
	rows: Schema.Array(TraceRow),
	scannedCount: Schema.Number,
	hiddenCount: Schema.Number,
})
export type TracesPage = typeof TracesPage.Type

/** The list's page size. */
export const PAGE_SIZE = 100

type Search = typeof TracesSearch.Type

/** The URL filters and window, the org pin overriding URL namespaces. */
export const listInput = (
	search: Search,
	window: TimeWindow,
	pinnedNamespace: string | null,
	offset: number,
): ListTracesInput => {
	const isPinned = pinnedNamespace !== null
	return {
		services: search.services,
		spanNames: search.spanNames,
		hasError: search.hasError,
		minDurationMs: search.minDurationMs,
		maxDurationMs: search.maxDurationMs,
		httpMethods: search.httpMethods,
		httpStatusCodes: search.httpStatusCodes,
		deploymentEnvs: search.deploymentEnvs,
		namespaces: isPinned ? [pinnedNamespace] : search.namespaces,
		attributeFilters: search.attributeFilters,
		resourceAttributeFilters: search.resourceAttributeFilters,
		startTime: window.startTime,
		endTime: window.endTime,
		rootOnly: search.rootOnly,
		serviceMatchMode: search.serviceMatchMode,
		spanNameMatchMode: search.spanNameMatchMode,
		deploymentEnvMatchMode: search.deploymentEnvMatchMode,
		namespaceMatchMode: isPinned ? undefined : search.namespaceMatchMode,
		excludedServices: search.excludedServices,
		excludedSpanNames: search.excludedSpanNames,
		excludedDeploymentEnvs: search.excludedDeploymentEnvs,
		excludedNamespaces: isPinned ? undefined : search.excludedNamespaces,
		excludedHttpMethods: search.excludedHttpMethods,
		excludedHttpStatusCodes: search.excludedHttpStatusCodes,
		hideNoise: search.hideNoise,
		minSpanCount: search.minSpanCount,
		sortBy: search.sortBy,
		sortDir: search.sortDir,
		limit: PAGE_SIZE,
		offset,
	}
}

const toRow = (trace: Trace): TraceRow => ({
	traceId: trace.traceId,
	spanId: trace.spanId,
	isRootSpan: trace.isRootSpan,
	startTime: trace.startTime,
	durationMs: trace.durationMs,
	spanCount: trace.spanCount,
	services: trace.services,
	rootSpanName: trace.rootSpanName,
	rootName: trace.rootSpan.name,
	rootKind: trace.rootSpan.kind,
	rootAttributes: trace.rootSpan.attributes,
	httpStatusCode: trace.rootSpan.http?.statusCode ?? null,
	hasError: trace.hasError,
})

export const TracesFacetsArgs = Schema.Struct({ orgId: Schema.String, window: TimeWindow })
export type TracesFacetsArgs = typeof TracesFacetsArgs.Type

export const tracesFacetsRead = cachedRead({
	operation: "getTracesFacets",
	idleTtlMs: IdleTtl.tracesFacets,
	schema: TracesFacets,
	orgId: (args: TracesFacetsArgs) => args.orgId,
	input: (args: TracesFacetsArgs) => ({ data: args.window }),
	load: ({ window }: TracesFacetsArgs) =>
		warehouseRead(
			Effect.map(
				getTracesFacets({ data: { startTime: window.startTime, endTime: window.endTime } }),
				(response) => response.data,
			),
		),
})

/** The rail's facets over the window; Reload leaves them, as the Foldkit page did. */
export class ReadTracesFacets extends Query.Service<ReadTracesFacets>()("maple/ReadTracesFacets", {
	args: TracesFacetsArgs,
	success: TracesFacets,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(tracesFacetsRead.fetcher)
}

export const ListTracesArgs = Schema.Struct({
	orgId: Schema.String,
	search: TracesSearch,
	window: TimeWindow,
	pinnedNamespace: Schema.NullOr(Schema.String),
})
export type ListTracesArgs = typeof ListTracesArgs.Type

/** The warehouse rows the pages so far consumed: the next page starts there. */
const nextOffset = (pages: ReadonlyArray<TracesPage>): number => pages.length * PAGE_SIZE

/**
 * The table's rows, a page of `PAGE_SIZE` at a time. A page that came back full before the noise
 * filter may have more behind it, until the deepest offset the API reads.
 */
export class ListTraces extends Query.InfiniteService<ListTraces>()("maple/ListTraces", {
	args: ListTracesArgs,
	page: TracesPage,
	items: (page: TracesPage) => page.rows,
	key: (row) => `${row.traceId}:${row.spanId}`,
	cursor: Schema.Number,
	next: (lastPage: TracesPage, allPages: ReadonlyArray<TracesPage>) =>
		lastPage.scannedCount === PAGE_SIZE && nextOffset(allPages) <= MAX_TRACES_LIST_OFFSET
			? Option.some(nextOffset(allPages))
			: Option.none(),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [TracesTag],
}) {
	static readonly layer = this.toLayer(({ search, window, pinnedNamespace }, cursor) =>
		warehouseRead(
			Effect.map(
				listTraces({
					data: listInput(
						search,
						window,
						pinnedNamespace,
						Option.getOrElse(cursor, () => 0),
					),
				}),
				(response): TracesPage => ({
					rows: Arr.map(response.data, toRow),
					scannedCount: response.meta.scannedCount,
					hiddenCount: response.meta.hiddenCount,
				}),
			),
		),
	)
}

/** The advanced filter's `attr.*` keys over the window, read once the dialog opens. */
export class ReadSpanAttributeKeys extends Query.Service<ReadSpanAttributeKeys>()(
	"maple/ReadSpanAttributeKeys",
	{
		args: { orgId: Schema.String, window: TimeWindow },
		success: LookupNames,
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ window }) =>
		warehouseRead(autocompleteLookup("spanAttributeKeys", window)),
	)
}

/** Reload: the list reads again past its cache (the facets stay, as the Foldkit page kept them). */
export class RefreshTraces extends Command.Service<RefreshTraces>()("traces/RefreshTraces", {
	invalidates: () => [TracesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

// --- one trace -----------------------------------------------------------------------------------

export const ProductEvent = Schema.Struct({
	eventName: Schema.String,
	spanId: Schema.String,
	serviceName: Schema.String,
	userId: Schema.String,
	groupId: Schema.String,
	visitorId: Schema.String,
	attributes: Schema.Record(Schema.String, Schema.String),
})
export type ProductEvent = typeof ProductEvent.Type

export const HierarchyArgs = Schema.Struct({
	orgId: Schema.String,
	traceId: TraceId,
	timestamp: Schema.optional(Schema.String),
})
export type HierarchyArgs = typeof HierarchyArgs.Type

/** The span hierarchy, keyed as the investigation's trace chips key it. */
export const spanHierarchyRead = cachedRead({
	operation: "getSpanHierarchy",
	idleTtlMs: IdleTtl.spanHierarchy,
	schema: TraceData,
	orgId: (args: HierarchyArgs) => args.orgId,
	input: ({ traceId, timestamp }: HierarchyArgs) => ({ data: { traceId, timestamp } }),
	load: ({ traceId, timestamp }: HierarchyArgs) =>
		warehouseRead(getSpanHierarchy({ data: { traceId, timestamp } })),
})

export class ReadSpanHierarchy extends Query.Service<ReadSpanHierarchy>()("maple/ReadSpanHierarchy", {
	args: HierarchyArgs,
	success: TraceData,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [TracesTag],
}) {
	static readonly layer = this.toLayer(spanHierarchyRead.fetcher)
}

export const SpanEventsArgs = Schema.Struct({
	orgId: Schema.String,
	traceId: TraceId,
	traceStartTime: Schema.String,
	totalDurationMs: Schema.Number,
})
export type SpanEventsArgs = typeof SpanEventsArgs.Type

const dataOf = <A extends { readonly orgId: string }>({ orgId: _orgId, ...data }: A) => data

export const spanEventsRead = cachedRead({
	operation: "getTraceSpanEvents",
	idleTtlMs: IdleTtl.traceSpanEvents,
	schema: SpanEvents,
	orgId: (args: SpanEventsArgs) => args.orgId,
	input: (args: SpanEventsArgs) => ({ data: dataOf(args) }),
	load: (args: SpanEventsArgs) =>
		warehouseRead(
			Effect.map(getTraceSpanEvents({ data: dataOf(args) }), (events) => Rec.fromEntries(events)),
		),
})

export class ReadTraceSpanEvents extends Query.Service<ReadTraceSpanEvents>()("maple/ReadTraceSpanEvents", {
	args: SpanEventsArgs,
	success: SpanEvents,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(spanEventsRead.fetcher)
}

/** A correlation read: the trace's span window plus 5 minutes either side, 15 s-snapped. */
export const CorrelationArgs = Schema.Struct({
	orgId: Schema.String,
	traceId: TraceId,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type CorrelationArgs = typeof CorrelationArgs.Type

export const logsCountRead = cachedRead({
	operation: "getLogsCount",
	idleTtlMs: IdleTtl.logsCount,
	schema: Schema.Number,
	orgId: (args: CorrelationArgs) => args.orgId,
	input: (args: CorrelationArgs) => ({ data: dataOf(args) }),
	load: (args: CorrelationArgs) =>
		warehouseRead(
			Effect.map(getLogsCount({ data: dataOf(args) }), (response) => response.data[0]?.total ?? 0),
		),
})

export class ReadTraceLogsCount extends Query.Service<ReadTraceLogsCount>()("maple/ReadTraceLogsCount", {
	args: CorrelationArgs,
	success: Schema.Number,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(logsCountRead.fetcher)
}

export const productEventsRead = cachedRead({
	operation: "productEventsForTrace",
	idleTtlMs: IdleTtl.productEventsForTrace,
	schema: Schema.Array(ProductEvent),
	orgId: (args: CorrelationArgs) => args.orgId,
	input: (args: CorrelationArgs) => ({ data: dataOf(args) }),
	load: (args: CorrelationArgs) =>
		warehouseRead(
			Effect.map(getProductEventsForTrace({ data: dataOf(args) }), (response) =>
				Arr.map(response.data, (event): ProductEvent => ({
					eventName: event.eventName,
					spanId: event.spanId,
					serviceName: event.serviceName,
					userId: event.userId,
					groupId: event.groupId,
					visitorId: event.visitorId,
					attributes: event.attributes,
				})),
			),
		),
})

export class ReadTraceProductEvents extends Query.Service<ReadTraceProductEvents>()(
	"maple/ReadTraceProductEvents",
	{
		args: CorrelationArgs,
		success: Schema.Array(ProductEvent),
		error: LoadFailure,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(productEventsRead.fetcher)
}

export const ReplayArgs = Schema.Struct({ orgId: Schema.String, traceId: TraceId })
export type ReplayArgs = typeof ReplayArgs.Type

export const replayRead = cachedRead({
	operation: "getReplaysForTrace",
	idleTtlMs: IdleTtl.replaysForTrace,
	schema: Schema.NullOr(Schema.String),
	orgId: (args: ReplayArgs) => args.orgId,
	input: ({ traceId }: ReplayArgs) => ({ data: { traceId } }),
	load: ({ traceId }: ReplayArgs) =>
		warehouseRead(
			Effect.map(
				getReplaysForTrace({ data: { traceId } }),
				(response) => response.data[0]?.sessionId ?? null,
			),
		),
})

/** The first session that observed the trace, if any. */
export class ReadTraceReplay extends Query.Service<ReadTraceReplay>()("maple/ReadTraceReplay", {
	args: ReplayArgs,
	success: Schema.NullOr(Schema.String),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(replayRead.fetcher)
}

/** The clock at entry, for "16m ago": read once per page. */
export class ReadTraceClock extends Query.Service<ReadTraceClock>()("maple/ReadTraceClock", {
	args: { traceId: Schema.String },
	success: Schema.Number,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}

/** The trace's reads; Try again invalidates them. */
export const traceDataLayers = [
	ReadSpanHierarchy.layer,
	ReadTraceSpanEvents.layer,
	ReadTraceLogsCount.layer,
	ReadTraceProductEvents.layer,
	ReadTraceReplay.layer,
	ReadTraceClock.layer,
] as const
