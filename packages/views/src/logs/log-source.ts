import { TraceId } from "@maple/domain"
import { LogsFilters } from "@maple/domain/query-engine"
import { Context, type Effect, Schema } from "effect"
import type { LoadFailure } from "../data/load-failure"
import { type LogRecord, LogRecord as LogRecordSchema } from "../kit/logs/log-row-view"

// Where a log view's reads come from: the dashboard answers them from the API, Maple Local from
// `/local/query`. Views ask through this service and never fetch on their own. An optional
// method is a feature only some apps have: the view hides it when the source leaves it out.

const ResourceAttributeFilter = Schema.Struct({
	key: Schema.String,
	value: Schema.String,
	mode: Schema.Literal("equals"),
})

/** A page of logs, newest first unless `order` is `asc`; `listLogs`' input, as plain data. */
export const LogsRequest = Schema.Struct({
	limit: Schema.Number,
	services: Schema.optionalKey(Schema.Array(Schema.String)),
	/** The namespace pin, when the app has one. */
	namespaces: Schema.optionalKey(Schema.Array(Schema.String)),
	traceId: Schema.optionalKey(TraceId),
	startTime: Schema.optionalKey(Schema.String),
	endTime: Schema.optionalKey(Schema.String),
	order: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
	resourceAttributeFilters: Schema.optionalKey(Schema.Array(ResourceAttributeFilter)),
})
export type LogsRequest = typeof LogsRequest.Type

export const TraceSpansRequest = Schema.Struct({ traceId: TraceId, timestamp: Schema.String })
export type TraceSpansRequest = typeof TraceSpansRequest.Type

/** The trace's span names by id and its start, for a log timeline's dividers and offsets. */
export const TraceSpans = Schema.Struct({
	traceStartTime: Schema.NullOr(Schema.String),
	spanNames: Schema.Array(Schema.Struct({ spanId: Schema.String, spanName: Schema.String })),
})
export type TraceSpans = typeof TraceSpans.Type

/**
 * `LogsFilters` (`@maple/domain/query-engine`) as plain strings: what the explorer builds from its
 * URL, and what each source maps onto `CH.logs*Query` (`logsQueryOptions`) or the API.
 */
export const LogsFilterInput = Schema.toEncoded(LogsFilters)
export type LogsFilterInput = typeof LogsFilterInput.Type

/** A window of the warehouse's `DateTime` strings (`YYYY-MM-DD HH:mm:ss`). */
const windowFields = { startTime: Schema.String, endTime: Schema.String }

/**
 * A page of the logs explorer: newest first, `filters` as `CH.logsListQuery` takes them. `cursor`
 * is the previous page's own, opaque to the page: each source spells its keyset its own way.
 */
export const LogsSearchRequest = Schema.Struct({
	...windowFields,
	filters: LogsFilterInput,
	limit: Schema.Number,
	cursor: Schema.NullOr(Schema.String),
})
export type LogsSearchRequest = typeof LogsSearchRequest.Type

/** One page and the cursor of the next; `null` when the page came back short. */
export const LogsSearchPage = Schema.Struct({
	logs: Schema.Array(LogRecordSchema),
	cursor: Schema.NullOr(Schema.String),
})
export type LogsSearchPage = typeof LogsSearchPage.Type

export const LogFiltersRequest = Schema.Struct({ ...windowFields, filters: LogsFilterInput })
export type LogFiltersRequest = typeof LogFiltersRequest.Type

const FacetCount = Schema.Struct({ name: Schema.String, count: Schema.Number })

/**
 * The rail's facets with their counts, empty names dropped. `eventNames` comes from the hourly
 * attribute rollup: most used first, counted over the whole hours the window touches and not
 * narrowed by the request's filters.
 */
export const LogFacets = Schema.Struct({
	services: Schema.Array(FacetCount),
	severities: Schema.Array(FacetCount),
	deploymentEnvs: Schema.Array(FacetCount),
	namespaces: Schema.Array(FacetCount),
	eventNames: Schema.Array(FacetCount),
})
export type LogFacets = typeof LogFacets.Type

export const LogVolumeRequest = Schema.Struct({
	...windowFields,
	filters: LogsFilterInput,
	bucketSeconds: Schema.Number,
})
export type LogVolumeRequest = typeof LogVolumeRequest.Type

/** One histogram bucket: its start and the count per severity, severities folded to upper case. */
export const LogVolumeBucket = Schema.Struct({
	bucket: Schema.String,
	counts: Schema.Record(Schema.String, Schema.Number),
})
export type LogVolumeBucket = typeof LogVolumeBucket.Type

export const LogWindowRequest = Schema.Struct(windowFields)
export type LogWindowRequest = typeof LogWindowRequest.Type

/** A log attribute key and how many logs in the window carry it. */
export const LogAttributeKey = Schema.Struct({ name: Schema.String, count: Schema.Number })
export type LogAttributeKey = typeof LogAttributeKey.Type

/** `LogPattern` (`@maple/query-engine/observability`): one Drain template and its sample. */
export const LogPattern = Schema.Struct({
	template: Schema.String,
	count: Schema.Number,
	sample: Schema.String,
	severityCounts: Schema.Record(Schema.String, Schema.Number),
	serviceCounts: Schema.Record(Schema.String, Schema.Number),
})
export type LogPattern = typeof LogPattern.Type

/** The clusters, how many logs they were mined from and whether that sample hit its cap. */
export const LogPatterns = Schema.Struct({
	patterns: Schema.Array(LogPattern),
	totalSampled: Schema.Number,
	isTruncated: Schema.Boolean,
})
export type LogPatterns = typeof LogPatterns.Type

export class LogSource extends Context.Service<
	LogSource,
	{
		readonly listLogs: (request: LogsRequest) => Effect.Effect<ReadonlyArray<LogRecord>, LoadFailure>
		readonly traceSpans: (request: TraceSpansRequest) => Effect.Effect<TraceSpans, LoadFailure>
		/** The explorer's stream, one page at a time. */
		readonly searchLogs: (request: LogsSearchRequest) => Effect.Effect<LogsSearchPage, LoadFailure>
		readonly logFacets: (request: LogFiltersRequest) => Effect.Effect<LogFacets, LoadFailure>
		/** Log counts per bucket and severity, for the volume histogram. */
		readonly logVolume: (
			request: LogVolumeRequest,
		) => Effect.Effect<ReadonlyArray<LogVolumeBucket>, LoadFailure>
		/** The attribute keys the Columns picker offers, most used first. */
		readonly logAttributeKeys: (
			request: LogWindowRequest,
		) => Effect.Effect<ReadonlyArray<LogAttributeKey>, LoadFailure>
		/** Drain templates over the newest matching logs. A source without it has no Patterns mode. */
		readonly logPatterns?: (request: LogFiltersRequest) => Effect.Effect<LogPatterns, LoadFailure>
	}
>()("@maple/views/logs/LogSource") {}
