// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The traces pages on fixture data, for their tests and lab entries: no API, no writes. */
import { SpanId, TraceId } from "@maple/domain"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { SpanQueriesLayer } from "@maple/views/kit/traces/SpanQueries"
import type { SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import { TraceSource } from "@maple/views/traces/trace-source"
import { Effect, Layer, Schema } from "effect"
import type { TraceSearch } from "../../../route/search"
import { appRequestsLayer, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext, type MediaFlags } from "../../context"
import { Outbox } from "../../outbox"
import { ReadCorrelationSeries, ResolveCorrelationWindow } from "../../queries/infra-correlation"
import {
	ReadSpanHierarchy,
	ReadTraceClock,
	ReadTraceLogsCount,
	ReadTraceProductEvents,
	ReadTraceReplay,
	ReadTraceSpanEvents,
	RefreshTraces,
	type ProductEvent,
} from "../../queries/traces"

export const FIXTURE_NOW = Date.parse("2026-10-01T12:00:00Z")
export const FIXTURE_FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

export const FIXTURE_TRACE = "6843a8853182b32339b2dd5120d423f2"
const traceId = Schema.decodeSync(TraceId)(FIXTURE_TRACE)

const span = (
	id: string,
	name: string,
	service: string,
	start: string,
	durationMs: number,
	children: ReadonlyArray<SpanNodeData>,
	depth: number,
	isError = false,
): SpanNodeData => ({
	traceId,
	spanId: Schema.decodeSync(SpanId)(id),
	parentSpanId: "",
	spanName: name,
	serviceName: service,
	spanKind: depth === 0 ? "Server" : "Client",
	durationMs,
	startTime: start,
	statusCode: isError ? "Error" : "Ok",
	statusMessage: isError ? "pool timeout" : "",
	spanAttributes: depth === 0 ? { "http.method": "POST", "http.route": "/api/checkout" } : {},
	resourceAttributes: { "service.namespace": "shop" },
	children,
	depth,
})

/** A checkout trace: a cart read and a charge whose database call failed. */
export const FIXTURE_DB = span(
	"0f5ad6f96a94c689",
	"SELECT shop.payments",
	"checkout",
	"2026-10-01 11:43:32.441",
	62,
	[],
	2,
	true,
)
const CHARGE = span("1a2b3c4d5e6f7081", "charge", "checkout", "2026-10-01 11:43:32.431", 84, [FIXTURE_DB], 1)
const CART = span("2b3c4d5e6f708192", "GET cart", "storefront", "2026-10-01 11:43:32.415", 12, [], 1)
const ROOT = span(
	"5649cc1dd6f78f8c",
	"POST /api/checkout",
	"storefront",
	"2026-10-01 11:43:32.411",
	120,
	[CART, CHARGE],
	0,
)

export const FIXTURE_TRACE_DATA: TraceData = {
	traceId,
	spans: [ROOT, CART, CHARGE, FIXTURE_DB],
	rootSpans: [ROOT],
	totalDurationMs: 120,
	traceStartTime: "2026-10-01 11:43:32.411",
}

/** What a read answers: a value, a failure, or never (still loading). */
export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ fail: LoadFailure }> | "never"

const answer = <A>(value: Answer<A>): Effect.Effect<A, LoadFailure> =>
	value === "never" ? Effect.never : "ok" in value ? Effect.succeed(value.ok) : Effect.fail(value.fail)

export type TraceFixture = Readonly<{
	hierarchy?: Answer<TraceData> | undefined
	logsCount?: Answer<number> | undefined
	productEvents?: Answer<ReadonlyArray<ProductEvent>> | undefined
	replay?: Answer<string | null> | undefined
}>

/** A trace source that never answers: the span panel stays on its first paint. */
const quietTraceSource = Layer.succeed(TraceSource, {
	spanDetail: () => Effect.never,
	spanLogs: () => Effect.never,
	spanProfile: () => Effect.never,
})

/** One trace's reads, answered from `fixture` (the hierarchy loaded by default, the rest pending). */
export const traceFixtureData = (fixture: TraceFixture = {}) =>
	Layer.mergeAll(
		ReadSpanHierarchy.toLayer(() => answer(fixture.hierarchy ?? { ok: FIXTURE_TRACE_DATA })),
		ReadTraceClock.toLayer(() => Effect.succeed(FIXTURE_NOW)),
		ReadTraceSpanEvents.toLayer(() => Effect.never),
		ReadTraceLogsCount.toLayer(() => answer(fixture.logsCount ?? "never")),
		ReadTraceProductEvents.toLayer(() => answer(fixture.productEvents ?? "never")),
		ReadTraceReplay.toLayer(() => answer(fixture.replay ?? "never")),
		RefreshTraces.toLayer(() => Effect.void),
		ResolveCorrelationWindow.toLayer(() => Effect.never),
		ReadCorrelationSeries.toLayer(() => Effect.never),
		SpanQueriesLayer.pipe(Layer.provide(quietTraceSource)),
	)

/** The app requests, dropped: no root answers them in a test. */
export const silentAppRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	Outbox.silent,
)

export const traceFixtureLayer = (fixture: TraceFixture = {}) =>
	Layer.mergeAll(traceFixtureData(fixture), silentAppRequests)

/** The data with the real app requests, for the shell lab's island. */
export const traceIslandLayers = (fixture: TraceFixture = {}) => [traceFixtureData(fixture), ...appRequestsLayer] as const

export const traceFixtureProps = (
	search: typeof TraceSearch.Type = {},
	id = FIXTURE_TRACE,
	media: MediaFlags = DESKTOP_MEDIA,
) => ({
	traceId: id,
	search,
	context: fixtureNativeContext({ orgId: "org_parity", timeZone: "UTC" }),
	media,
})
