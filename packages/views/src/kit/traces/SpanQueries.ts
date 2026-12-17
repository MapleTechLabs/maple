// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Query } from "effect/ui"
import { SpanId, TraceId } from "@maple/domain"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { LoadFailure, toLoadFailure } from "../../data/load-failure"
import { LogEntry, SpanDetail, SpanLinkedFrom, SpanProfile, TraceSource } from "../../traces/trace-source"

// The span panel's reads (Effect UI) through `TraceSource`, the seam each app fills: the
// dashboard from the API, Maple Local from `/local/query`. A source with a result cache answers
// from it first and the read revalidates unless the cached answer is fresh. A new `refreshKey`
// reads again past that cache, the current answer staying up while it runs.

const ReadArgs = { readsCache: Schema.Boolean, refreshKey: Schema.String }

/** A cached answer first, then the fetched one unless the cached one is fresh; no cache, the fetch. */
export const cachedThenFetched = <A, E, R>(
	cached: Effect.Effect<Option.Option<Readonly<{ data: A; isFresh: boolean }>>, never, R>,
	fetched: Stream.Stream<A, E, R>,
): Stream.Stream<A, E, R> =>
	Stream.unwrap(
		Effect.map(cached, (hit) =>
			Option.match(hit, {
				onNone: () => fetched,
				onSome: ({ data, isFresh }) =>
					isFresh ? Stream.make(data) : Stream.concat(Stream.make(data), fetched),
			}),
		),
	)

/** The span's full attribute maps and events; none when the source has no row for the span. */
export class SpanDetailQuery extends Query.StreamService<SpanDetailQuery>()("maple/traces/SpanDetail", {
	args: { traceId: TraceId, spanId: SpanId, timestamp: Schema.String, ...ReadArgs },
	success: Schema.Option(SpanDetail),
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const source = yield* TraceSource
			return ({ traceId, spanId, timestamp, readsCache }) => {
				const request = { traceId, spanId, timestamp }
				const cached =
					readsCache && source.cachedSpanDetail !== undefined
						? Effect.map(
								source.cachedSpanDetail(request),
								Option.map(({ data, isFresh }) => ({ data: Option.some(data), isFresh })),
							)
						: Effect.succeedNone
				return cachedThenFetched(cached, Stream.fromEffect(source.spanDetail(request)))
			}
		}),
	)
}

/** The Logs tab's page size; a full page reads "100+". */
export const LOG_LIMIT = 100

/** The logs carrying the span's context, newest first, up to `LOG_LIMIT`. */
export class SpanLogsQuery extends Query.StreamService<SpanLogsQuery>()("maple/traces/SpanLogs", {
	args: {
		traceId: TraceId,
		spanId: SpanId,
		startTime: Schema.String,
		durationMs: Schema.Number,
		limit: Schema.Number,
		...ReadArgs,
	},
	success: Schema.Array(LogEntry),
	error: LoadFailure,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const source = yield* TraceSource
			return ({ readsCache, refreshKey: _refreshKey, ...request }) => {
				const cached =
					readsCache && source.cachedSpanLogs !== undefined
						? source.cachedSpanLogs(request)
						: Effect.succeedNone
				return cachedThenFetched(cached, Stream.fromEffect(source.spanLogs(request)))
			}
		}),
	)
}

/** The stacks sampled while the span and its descendants ran; null when none, or the source has no profiles. */
export class SpanProfileQuery extends Query.Service<SpanProfileQuery>()("maple/traces/SpanProfile", {
	args: {
		traceId: TraceId,
		spanIds: Schema.Array(Schema.String),
		startTime: Schema.String,
		durationMs: Schema.Number,
		refreshKey: Schema.String,
	},
	success: Schema.NullOr(SpanProfile),
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const source = yield* TraceSource
			return ({ refreshKey: _refreshKey, ...request }) =>
				source.spanProfile === undefined
					? Effect.succeed(null)
					: Effect.map(source.spanProfile(request), Option.getOrNull)
		}),
	)
}

const NO_LINKING_SPANS: SpanLinkedFrom = { spans: [], truncated: false }

/** The spans whose links name the span, newest first; none when the source cannot look them up. */
export class SpanLinkedFromQuery extends Query.Service<SpanLinkedFromQuery>()("maple/traces/SpanLinkedFrom", {
	args: { traceId: TraceId, spanId: SpanId, timestamp: Schema.String, refreshKey: Schema.String },
	success: SpanLinkedFrom,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const source = yield* TraceSource
			return ({ refreshKey: _refreshKey, ...request }) =>
				source.spanLinkedFrom === undefined
					? Effect.succeed(NO_LINKING_SPANS)
					: source.spanLinkedFrom(request)
		}),
	)
}

/** Every span panel read, over the `TraceSource` the app provides. */
export const SpanQueriesLayer = Layer.mergeAll(
	SpanDetailQuery.layer,
	SpanLogsQuery.layer,
	SpanProfileQuery.layer,
	SpanLinkedFromQuery.layer,
)

/** A read's result as the view draws it: loading, failed, or its data (kept while a refresh runs). */
export const matchRead = <A, B>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (data: A) => B }>,
): B =>
	AsyncResult.matchWithError(result, {
		onInitial: cases.onEmpty,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: (success) => cases.onData(success.value),
	})

/** The read's data, if it has any. */
export const dataOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): Option.Option<A> =>
	AsyncResult.isSuccess(result) ? Option.some(result.value) : Option.none()
