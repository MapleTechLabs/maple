// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Local trace detail page's Model, messages and reads (`LocalTraceDetailPage.ts` draws it):
 * one trace's spans, its Waterfall / Timeline / Flow tabs and the span panel, following the
 * hash's `view` and `spanId`, and a log sheet over the panel's Logs tab.
 */
import { Command, Query, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { SpanId, TraceId } from "@maple/domain"
import { LoadFailure } from "@maple/views/data/load-failure"
import { SpanQueriesLayer } from "@maple/views/kit/traces/SpanQueries"
import { logQueriesLayer } from "@maple/views/logs/queries"
import { RELOAD_SPIN } from "@maple/views/data/timing"
import { findSpanById } from "@maple/views/service-map/trace-flow/flow-graph"
import { TraceData } from "@maple/views/traces/trace-data"
import { LogRecord } from "@maple/views/ui/logs/log-row-view"
import { Array as Arr, Duration, Effect, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import { AsyncResult } from "effect/reactivity"
import { LocalQueryCache } from "../../../data/query-cache"
import { fetchTrace } from "../../../data/trace-fetch"
import { cachedSpanLogRecords, fetchSpanLogRecords } from "../../../data/trace-source"
import { type LocalLog, logKey, toLogRecord } from "../../../lib/log-shape"
import { withParams } from "../../../page/contract"
import { parseRoute, queryOf } from "../../../route"
import { NativePageProps } from "../../context"

export type TraceView = "waterfall" | "timeline" | "flow"
export const TAB_VALUES: ReadonlyArray<TraceView> = ["waterfall", "timeline", "flow"]

export const LocalTraceDetailModel = Schema.Struct({
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
	/** The root's clock when the trace last settled, for the "New data" pill. */
	loadedAtMs: Schema.Number,
	colorBy: Schema.String,
	/** The log sheet's log, kept while it animates out; one opening of it is a session. */
	sheetLog: Schema.NullOr(LogRecord),
	isSheetOpen: Schema.Boolean,
	sheetSession: Schema.Number,
	/** The hash the sheet opened on: the hash moving on (its trace link) closes it. */
	sheetHash: Schema.String,
})
export type LocalTraceDetailModel = typeof LocalTraceDetailModel.Type

export const LocalTraceDetailMessage = UiSchema.TaggedEnum({
	ClickedBack: {},
	ClickedRefresh: {},
	SettledTrace: {},
	CompletedReloadSpin: { version: Schema.Number },
	PressedEscape: {},
	SelectedTab: { value: Schema.String },
	PickedSpan: { spanId: Schema.NullOr(Schema.String) },
	ChangedColorBy: { colorBy: Schema.String },
	RequestedLog: { key: Schema.String },
	/** A Logs-tab row's whole log: the log sheet opens on it; none, and the panel reads again. */
	ReadSpanLog: { log: Schema.NullOr(LogRecord) },
	RequestedCloseSheet: {},
	SelectedSheetLog: { log: LogRecord },
})
export type LocalTraceDetailMessage = typeof LocalTraceDetailMessage.Type

/** The trace read; Refresh invalidates it. */
export const TraceDetailTag = Query.Tag("local-trace-detail")

export const TraceArgs = { traceId: Schema.String, apiBase: Schema.String }

/** The trace's spans: none when the trace has no spans (or its id is not a trace id). */
export class ReadLocalTrace extends Query.Service<ReadLocalTrace>()("local/ReadTrace", {
	args: TraceArgs,
	success: Schema.Option(TraceData),
	error: LoadFailure,
	staleTime: Duration.infinity,
	tags: [TraceDetailTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			HttpClient.HttpClient,
			(http) => (args: Schema.Struct.Type<typeof TraceArgs>) =>
				Effect.provideService(fetchTrace(args.traceId, args.apiBase), HttpClient.HttpClient, http),
		),
	)
}

export class RefreshTraceDetail extends Command.Service<RefreshTraceDetail>()("local/RefreshTraceDetail", {
	invalidates: () => [TraceDetailTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export const CompleteTraceDetailReloadSpin = Command.make(
	"local/CompleteTraceDetailReloadSpin",
	{ args: { version: Schema.Number } },
	({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), LocalTraceDetailMessage.CompletedReloadSpin({ version })),
)

/**
 * A Logs-tab row's whole log: from the cache the panel's read filled, else read again. None when
 * the source no longer has it (or the read failed).
 */
export class ReadSpanLog extends Command.Service<ReadSpanLog>()("local/ReadSpanLog", {
	args: {
		traceId: TraceId,
		spanId: SpanId,
		startTime: Schema.String,
		durationMs: Schema.Number,
		limit: Schema.Number,
		key: Schema.String,
		apiBase: Schema.String,
	},
	success: Schema.NullOr(LogRecord),
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<LocalQueryCache | HttpClient.HttpClient>(),
			(context) =>
				({ key, apiBase, ...request }) => {
					const find = (logs: ReadonlyArray<LocalLog>) =>
						Arr.findFirst(logs, (log) => logKey(log) === key)
					return Effect.gen(function* () {
						const hit = yield* cachedSpanLogRecords(request)
						const cached = Option.flatMap(hit, (found) => find(found.data))
						const log = Option.isSome(cached)
							? cached
							: yield* Effect.map(fetchSpanLogRecords(request, apiBase), find)
						return Option.match(log, { onNone: () => null, onSome: toLogRecord })
					}).pipe(
						Effect.orElseSucceed(() => null),
						Effect.provide(context),
					)
				},
		),
	)
}

/** The trace id from `/traces/<id>`. */
export const traceIdOf = (props: NativePageProps): string => {
	const route = parseRoute(props.context.location.path)
	return route._tag === "TraceDetail" ? route.traceId : ""
}

const isTraceView = (value: string | null): value is TraceView =>
	Arr.some(TAB_VALUES, (view) => view === value)

/** The hash's `view` (timeline by default). */
export const viewOf = (props: NativePageProps): TraceView => {
	const raw = queryOf(props.context.location).get("view")
	return isTraceView(raw) ? raw : "timeline"
}

/** The hash's `spanId` in the rendered tree. */
export const selectedSpanOf = (props: NativePageProps, trace: TraceData) => {
	const spanId = queryOf(props.context.location).get("spanId") || undefined
	return spanId === undefined ? undefined : findSpanById(trace.rootSpans, spanId)
}

export const LocalTraceDetailDef = Html.component({
	name: "LocalTraceDetailPage",
	props: NativePageProps,
	model: LocalTraceDetailModel,
	message: LocalTraceDetailMessage,
	queries: {
		trace: {
			query: ReadLocalTrace,
			args: ({ props }) => ({ traceId: traceIdOf(props), apiBase: props.context.env.apiBase }),
			onChange: (result) => (result.waiting ? undefined : LocalTraceDetailMessage.SettledTrace()),
		},
	},
})

/** The loaded trace, if any (a refetch keeps the last). */
export const loadedTrace = (trace: AsyncResult.AsyncResult<Option.Option<TraceData>, LoadFailure>) =>
	Option.flatten(AsyncResult.value(trace))

export const paramsHash = (
	props: NativePageProps,
	updates: Readonly<Record<string, string | null>>,
): string => withParams(props.context.location, updates)

export const localTraceDetailDataLayers = [
	ReadLocalTrace.layer,
	RefreshTraceDetail.layer,
	ReadSpanLog.layer,
	SpanQueriesLayer,
	logQueriesLayer,
] as const

/** The hash as the sheet keys its opening: the sheet closes once the hash moves on. */
export const hashOf = (props: NativePageProps): string => paramsHash(props, {})
