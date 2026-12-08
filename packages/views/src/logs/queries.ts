// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The log views' reads as Effect UI queries, each answered by the app's `LogSource`: a host
 * provides `logQueriesLayer` over its own `LogSource` Layer. Every query is keyed by `scope` (the
 * org, or Local's single tenant) and its request, and only refetches when its args move or a
 * Command invalidates `LogsTag` (Reload, Try again).
 */
import { Command, Query } from "effect/ui"
import { Duration, Effect, Layer, Option, Schema } from "effect"
import { LoadFailure } from "../data/load-failure"
import { LogRecord } from "../kit/logs/log-row-view"
import { PAGE_SIZE } from "./explorer/derive"
import { contextKey } from "./log-sheet/panels"
import {
	LogAttributeKey,
	LogFacets,
	LogFiltersRequest,
	LogPatterns,
	LogSource,
	LogsRequest,
	LogsSearchPage,
	LogVolumeBucket,
	LogVolumeRequest,
	LogWindowRequest,
	TraceSpans,
	TraceSpansRequest,
} from "./log-source"

/** Every log read; Reload and Try again invalidate it. */
export const LogsTag = Query.Tag("logs")

type Source = Parameters<Parameters<typeof LogSource.use>[0]>[0]

/** A fetcher built from the app's source. */
const withSource = <A>(build: (source: Source) => A) =>
	LogSource.use((source) => Effect.succeed(build(source)))

const common = { error: LoadFailure, staleTime: Duration.infinity, tags: [LogsTag] } as const

const scoped = <F extends Schema.Struct.Fields>(fields: F) => ({ scope: Schema.String, ...fields })

/** The explorer's stream, newest first, a page of `PAGE_SIZE` at a time after the last cursor. */
export class SearchLogs extends Query.InfiniteService<SearchLogs>()("logs/SearchLogs", {
	args: scoped(LogFiltersRequest.fields),
	page: LogsSearchPage,
	items: (page: LogsSearchPage) => page.logs,
	key: (log) => contextKey(log),
	cursor: Schema.String,
	next: (lastPage) => Option.fromNullishOr(lastPage.cursor),
	...common,
}) {
	static readonly layer = this.toLayer(
		withSource(
			(source) =>
				({ scope: _, ...request }, cursor) =>
					source.searchLogs({ ...request, limit: PAGE_SIZE, cursor: Option.getOrNull(cursor) }),
		),
	)
}

export class ReadLogFacets extends Query.Service<ReadLogFacets>()("logs/ReadLogFacets", {
	args: scoped(LogFiltersRequest.fields),
	success: LogFacets,
	...common,
}) {
	static readonly layer = this.toLayer(
		withSource(
			(source) =>
				({ scope: _, ...request }) =>
					source.logFacets(request),
		),
	)
}

export class ReadLogVolume extends Query.Service<ReadLogVolume>()("logs/ReadLogVolume", {
	args: scoped(LogVolumeRequest.fields),
	success: Schema.Array(LogVolumeBucket),
	...common,
}) {
	static readonly layer = this.toLayer(
		withSource(
			(source) =>
				({ scope: _, ...request }) =>
					source.logVolume(request),
		),
	)
}

/** What the Columns picker offers. */
export class ReadLogAttributeKeys extends Query.Service<ReadLogAttributeKeys>()("logs/ReadLogAttributeKeys", {
	args: scoped(LogWindowRequest.fields),
	success: Schema.Array(LogAttributeKey),
	...common,
}) {
	static readonly layer = this.toLayer(
		withSource(
			(source) =>
				({ scope: _, ...request }) =>
					source.logAttributeKeys(request),
		),
	)
}

const NO_PATTERNS: LogPatterns = { patterns: [], totalSampled: 0, isTruncated: false }

/** Drain templates; a source without `logPatterns` answers none (the toolbar never asks it). */
export class ReadLogPatterns extends Query.Service<ReadLogPatterns>()("logs/ReadLogPatterns", {
	args: scoped(LogFiltersRequest.fields),
	success: LogPatterns,
	...common,
}) {
	static readonly layer = this.toLayer(
		withSource(
			(source) =>
				({ scope: _, ...request }) =>
					source.logPatterns === undefined
						? Effect.succeed(NO_PATTERNS)
						: source.logPatterns(request),
		),
	)
}

/** What the source can do: the Patterns mode follows the source, not a flag. */
export class ReadLogSourceFeatures extends Query.Service<ReadLogSourceFeatures>()(
	"logs/ReadLogSourceFeatures",
	{
		success: Schema.Struct({ hasPatterns: Schema.Boolean }),
		staleTime: Duration.infinity,
	},
) {
	static readonly layer = this.toLayer(
		withSource((source) => () => Effect.succeed({ hasPatterns: source.logPatterns !== undefined })),
	)
}

/** A plain list of logs: the sheet's context and its trace timeline. */
export class ListLogs extends Query.Service<ListLogs>()("logs/ListLogs", {
	args: { scope: Schema.String, request: LogsRequest },
	success: Schema.Array(LogRecord),
	...common,
}) {
	static readonly layer = this.toLayer(
		withSource(
			(source) =>
				({ request }) =>
					source.listLogs(request),
		),
	)
}

/** The trace's span names and start, for the timeline's dividers and offsets. */
export class ReadTraceSpans extends Query.Service<ReadTraceSpans>()("logs/ReadTraceSpans", {
	args: scoped(TraceSpansRequest.fields),
	success: TraceSpans,
	...common,
}) {
	static readonly layer = this.toLayer(
		withSource(
			(source) =>
				({ scope: _, ...request }) =>
					source.traceSpans(request),
		),
	)
}

/** Every log read over the app's `LogSource`. */
export const logQueriesLayer = Layer.mergeAll(
	SearchLogs.layer,
	ReadLogFacets.layer,
	ReadLogVolume.layer,
	ReadLogAttributeKeys.layer,
	ReadLogPatterns.layer,
	ReadLogSourceFeatures.layer,
	ListLogs.layer,
	ReadTraceSpans.layer,
)

/** Try again, Reload: every log read refetches. */
export class RefreshLogs extends Command.Service<RefreshLogs>()("logs/RefreshLogs", {
	invalidates: () => [LogsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
