/** The traces pages on fixture data, for their tests and lab entries: no API, no writes. */
import { GetCommitDetail } from "../../kit/CommitCard"
import { setupPromptFixture } from "../../kit/setup-prompt-fixtures"
import { SpanId, TraceId } from "@maple/domain"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { SpanQueriesLayer } from "@maple/views/kit/traces/SpanQueries"
import { logFixtureLayer } from "@maple/views/logs/fixture-layers"
import type { SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import {
	type SpanDetail,
	type SpanDetailRequest,
	type SpanLinkedFrom,
	type SpanLinkedFromRequest,
	type SpanProfile,
	type SpanProfileRequest,
	TraceSource,
} from "@maple/views/traces/trace-source"
import { Number as Num, Array as Arr, Effect, Layer, Option, Result, Schema, String as Str } from "effect"
import type { SavedView } from "../../kit/saved-views/model"
import type { TraceSearch, TracesSearch } from "../../route/search"
import { appRequestsLayer, CloseRailSheet, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext, type MediaFlags } from "../../context"
import { Outbox } from "../../outbox"
import {
	CreateSavedView,
	DeleteSavedView,
	FetchSavedViews,
	RenameSavedView,
	SavedViewsMessage,
	SetSavedViewVisibility,
	UpdateSavedViewState,
} from "../../kit/SavedViews"
import { ReadCorrelationSeries, ResolveCorrelationWindow } from "../../queries/infra-correlation"
import { ReadResourceAttributeKeys } from "../../queries/logs-list"
import { ReadSignalPresence } from "../../queries/users"
import { ReadWhereKeyValues } from "../../queries/where-values"
import {
	ListTraces,
	ReadSpanAttributeKeys,
	ReadSpanHierarchy,
	ReadSpanLog,
	ReadTraceClock,
	ReadTraceRootCounts,
	ReadTracesFacets,
	ResolveTracesWindow,
	type TraceRow,
	type TraceRootCounts,
	type TracesFacets,
	type TracesPage,
	ReadTraceLogsCount,
	ReadTraceProductEvents,
	ReadTraceReplay,
	ReadTraceSpanEvents,
	RefreshTraces,
	type ProductEvent,
} from "../../queries/traces"

/** 2026-10-01 12:00:00 UTC. */
export const FIXTURE_NOW = 1_790_856_000_000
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
export const FIXTURE_CHARGE = span(
	"1a2b3c4d5e6f7081",
	"charge",
	"checkout",
	"2026-10-01 11:43:32.431",
	84,
	[FIXTURE_DB],
	1,
)
const CART = span("2b3c4d5e6f708192", "GET cart", "storefront", "2026-10-01 11:43:32.415", 12, [], 1)
export const FIXTURE_COMMIT = "3f9c21ab47d0e8615c2b9f7a4d6e1083b5c7f924"
const ROOT: SpanNodeData = {
	...span(
		"5649cc1dd6f78f8c",
		"POST /api/checkout",
		"storefront",
		"2026-10-01 11:43:32.411",
		120,
		[CART, FIXTURE_CHARGE],
		0,
	),
	resourceAttributes: {
		"service.namespace": "shop",
		"deployment.environment.name": "production",
		"vcs.ref.head.revision": FIXTURE_COMMIT,
	},
}

const parented = (node: SpanNodeData, parentSpanId: string): SpanNodeData => ({
	...node,
	parentSpanId,
	children: Arr.map(node.children, (child) => parented(child, node.spanId)),
})

export const FIXTURE_TRACE_DATA: TraceData = {
	traceId,
	spans: [ROOT, CART, FIXTURE_CHARGE, FIXTURE_DB],
	rootSpans: [parented(ROOT, "")],
	totalDurationMs: 120,
	traceStartTime: "2026-10-01 11:43:32.411",
}

/** A span id from its index, sixteen hex characters. */
const indexedSpanId = (index: number): string => Str.padStart(16, "0")(index.toString(16))

const BATCHES = 50
const WRITES_PER_BATCH = 99

/** One batch of an import: its writes run one after another, 2 ms each. */
const batchSpan = (batch: number, writes: number): SpanNodeData => {
	const first = Num.increment(Num.multiply(batch, Num.increment(WRITES_PER_BATCH)))
	const startMs = Num.sum(411, Num.multiply(batch, 200))
	const at = (offsetMs: number) =>
		`2026-10-01 11:43:${Str.padStart(2, "0")(String(Num.sum(32, Math.floor(Num.divideUnsafe(offsetMs, 1000)))))}.${Str.padStart(3, "0")(String(Num.remainder(offsetMs, 1000)))}`
	return span(
		indexedSpanId(first),
		`import batch ${Num.increment(batch)}`,
		"importer",
		at(startMs),
		198,
		Arr.makeBy(writes, (write) =>
			span(
				indexedSpanId(Num.sum(Num.increment(first), write)),
				"INSERT shop.events",
				"importer",
				at(Num.sum(startMs, Num.multiply(write, 2))),
				2,
				[],
				2,
			),
		),
		1,
	)
}

const IMPORT_ROOT = span(
	indexedSpanId(0),
	"POST /api/import",
	"storefront",
	"2026-10-01 11:43:32.411",
	10_000,
	// The read stops at 5,000 spans, mid-way through the last batch it reached.
	Arr.makeBy(BATCHES, (batch) =>
		batchSpan(
			batch,
			batch === Num.decrement(BATCHES) ? Num.decrement(WRITES_PER_BATCH) : WRITES_PER_BATCH,
		),
	),
	0,
)

const flatSpans = (nodes: ReadonlyArray<SpanNodeData>): ReadonlyArray<SpanNodeData> =>
	Arr.flatMap(nodes, (node) => [node, ...flatSpans(node.children)])

const IMPORT_TREE = parented(IMPORT_ROOT, "")

/** An import whose trace stores 12,431 spans: the read returns the first 5,000 and says so. */
export const FIXTURE_TRUNCATED_TRACE: TraceData = {
	traceId,
	spans: flatSpans([IMPORT_TREE]),
	rootSpans: [IMPORT_TREE],
	totalDurationMs: 10_000,
	traceStartTime: "2026-10-01 11:43:32.411",
	truncated: true,
	totalSpanCount: 12_431,
}

/**
 * The failed database call read in full: the job that enqueued it (another trace) and the cart
 * read beside it as links, its instrumentation scope, a `tracestate` and a 1 in 10 sample rate.
 */
export const FIXTURE_OTEL_DETAIL: SpanDetail = {
	spanAttributes: {
		"db.system.name": "postgresql",
		"db.namespace": "shop",
		"db.operation.name": "SELECT",
		"db.query.text": "SELECT id, amount FROM payments WHERE order_id = $1",
		"server.address": "pg-primary.internal",
	},
	resourceAttributes: {
		"service.name": "checkout",
		"service.namespace": "shop",
		"deployment.environment.name": "production",
		"telemetry.sdk.language": "nodejs",
	},
	events: [],
	links: [
		{
			traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
			spanId: "00f067aa0ba902b7",
			traceState: "",
			attributes: {
				"messaging.operation.type": "process",
				"messaging.destination.name": "payments.retry",
			},
		},
		{ traceId: FIXTURE_TRACE, spanId: "2b3c4d5e6f708192", traceState: "", attributes: {} },
	],
	scope: {
		name: "@opentelemetry/instrumentation-pg",
		version: "0.51.1",
		schemaUrl: "https://opentelemetry.io/schemas/1.30.0",
		attributes: { "db.client.pool": "primary" },
	},
	traceState: "ot=th:e666;rv:8c2a11f0b3d4e5",
	sampleRate: 10,
	resourceSchemaUrl: "",
}

/** Two spans of other traces that link to the failed database call: a retry job and a webhook. */
export const FIXTURE_LINKED_FROM: SpanLinkedFrom = {
	spans: [
		{
			traceId: "9c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f",
			spanId: "7a8b9c0d1e2f3a4b",
			serviceName: "payments-worker",
			spanName: "payments.retry process",
			spanKind: "Consumer",
			startTime: "2026-10-01T11:43:41.902Z",
		},
		{
			traceId: "0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a",
			spanId: "5c6d7e8f9a0b1c2d",
			serviceName: "notifications",
			spanName: "POST /webhooks/payment-failed",
			spanKind: "Server",
			startTime: "2026-10-01T11:44:03.118Z",
		},
	],
	truncated: false,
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
	/** Answers the span panel's detail read; left out, the panel stays on its first paint. */
	spanDetail?: ((request: SpanDetailRequest) => Option.Option<SpanDetail>) | undefined
	/** Answers the span panel's profile read; left out, the read stays pending and hides the Profile tab. */
	spanProfile?: ((request: SpanProfileRequest) => Option.Option<SpanProfile>) | undefined
	/** Answers the span panel's linked-from read; left out, the source has none, as Maple Local. */
	spanLinkedFrom?: ((request: SpanLinkedFromRequest) => SpanLinkedFrom) | undefined
}>

/** A trace source answering whatever the fixture supplies; the rest stays pending. */
const fixtureTraceSource = ({ spanDetail, spanProfile, spanLinkedFrom }: TraceFixture) =>
	Layer.succeed(TraceSource, {
		...Option.match(Option.fromUndefinedOr(spanLinkedFrom), {
			onNone: () => undefined,
			onSome: (linkedFrom) => ({
				spanLinkedFrom: (request: SpanLinkedFromRequest) => Effect.succeed(linkedFrom(request)),
			}),
		}),
		spanDetail:
			spanDetail === undefined ? () => Effect.never : (request) => Effect.succeed(spanDetail(request)),
		spanLogs: () => Effect.never,
		spanProfile:
			spanProfile === undefined
				? () => Effect.never
				: (request) => Effect.succeed(spanProfile(request)),
	})

/** One trace's reads, answered from `fixture` (the hierarchy loaded by default, the rest pending). */
export const traceFixtureData = (fixture: TraceFixture = {}) =>
	Layer.mergeAll(
		ReadSpanHierarchy.toLayer(() => answer(fixture.hierarchy ?? { ok: FIXTURE_TRACE_DATA })),
		ReadSpanLog.toLayer(() => Effect.succeed(null)),
		ReadTraceClock.toLayer(() => Effect.succeed(FIXTURE_NOW)),
		ReadTraceSpanEvents.toLayer(() => Effect.never),
		ReadTraceLogsCount.toLayer(() => answer(fixture.logsCount ?? "never")),
		ReadTraceProductEvents.toLayer(() => answer(fixture.productEvents ?? "never")),
		ReadTraceReplay.toLayer(() => answer(fixture.replay ?? "never")),
		GetCommitDetail.toLayer(({ sha }) =>
			Effect.succeed({
				provider: "github",
				sha,
				message: "Retry a charge when the pool is exhausted",
				authorName: "Dana Reyes",
				authorLogin: "dana",
				authorAvatarUrl: null,
				committedAt: Num.subtract(FIXTURE_NOW, 7_200_000),
				htmlUrl: `https://github.com/acme/shop/commit/${sha}`,
				repoFullName: "acme/shop",
			}),
		),
		RefreshTraces.toLayer(() => Effect.void),
		ResolveCorrelationWindow.toLayer(() => Effect.never),
		ReadCorrelationSeries.toLayer(() => Effect.never),
		SpanQueriesLayer.pipe(Layer.provide(fixtureTraceSource(fixture))),
		logFixtureLayer({ panels: "never" }),
	)

/** The app requests, dropped: no root answers them in a test. */
export const silentAppRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	CloseRailSheet.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	Outbox.silent,
)

export const traceFixtureLayer = (fixture: TraceFixture = {}) =>
	Layer.mergeAll(traceFixtureData(fixture), silentAppRequests)

/** The data with the real app requests, for the shell lab's island. */
export const traceIslandLayers = (fixture: TraceFixture = {}) =>
	[traceFixtureData(fixture), ...appRequestsLayer] as const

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

// --- `/traces` -----------------------------------------------------------------------------------

export const FIXTURE_WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
/** Seven days: longer than the day the trace index reads at a time. */
export const FIXTURE_WEEK_WINDOW = { startTime: "2026-09-24 12:00:00", endTime: "2026-10-01 12:00:00" }
type TimeWindowFixture = typeof FIXTURE_WINDOW

/** A list row: alternating services and root spans, the second one a failed request. */
export const fixtureRow = (index: number, overrides: Partial<TraceRow> = {}): TraceRow => ({
	traceId: Str.padStart(32, "0")(index.toString(16)),
	spanId: `span-${index}`,
	isRootSpan: true,
	startTime: `2026-10-01 11:5${Num.remainder(index, 10)}:00`,
	durationMs: Num.sum(40, Num.multiply(index, 37)),
	spanCount: Num.sum(3, index),
	services: Num.remainder(index, 2) === 0 ? ["storefront"] : ["storefront", "checkout"],
	rootSpanName: Num.remainder(index, 3) === 0 ? "POST /api/checkout" : "GET /cart",
	rootName: Num.remainder(index, 3) === 0 ? "POST /api/checkout" : "GET /cart",
	rootKind: "Server",
	rootAttributes: { "http.method": Num.remainder(index, 3) === 0 ? "POST" : "GET" },
	httpStatusCode: index === 2 ? 500 : 200,
	hasError: index === 2,
	rootless: false,
	genAi: null,
	...overrides,
})

export const FIXTURE_PAGE: TracesPage = {
	rows: Arr.map(Arr.range(1, 8), (i) => fixtureRow(i)),
	scannedCount: 8,
	hiddenCount: 0,
	limit: 100,
}
export const EMPTY_PAGE: TracesPage = { rows: [], scannedCount: 0, hiddenCount: 0, limit: 100 }

export const FIXTURE_FACETS: TracesFacets = {
	services: [
		{ name: "storefront", count: 8 },
		{ name: "checkout", count: 4 },
	],
	spanNames: [
		{ name: "GET /cart", count: 6 },
		{ name: "POST /api/checkout", count: 2 },
	],
	httpMethods: [
		{ name: "GET", count: 6 },
		{ name: "POST", count: 2 },
	],
	httpStatusCodes: [
		{ name: "200", count: 7 },
		{ name: "500", count: 1 },
	],
	deploymentEnvs: [{ name: "production", count: 8 }],
	namespaces: [{ name: "shop", count: 8 }],
	errorCount: 1,
	durationStats: { minDurationMs: 77, maxDurationMs: 336, p50DurationMs: 180, p95DurationMs: 320 },
}

/** A window with no stored root: every facet reads stored roots, so each comes back empty. */
export const EMPTY_FACETS: TracesFacets = {
	services: [],
	spanNames: [],
	httpMethods: [],
	httpStatusCodes: [],
	deploymentEnvs: [],
	namespaces: [],
	errorCount: 0,
	durationStats: { minDurationMs: 0, maxDurationMs: 0, p50DurationMs: 0, p95DurationMs: 0 },
}

export const FIXTURE_ROOT_COUNTS: TraceRootCounts = { stored: 8, missing: 2, unknown: 0 }

/** What the list's reads answer (loaded by default) and the saved views. */
export type TracesListFixture = Readonly<{
	list?: Answer<TracesPage> | undefined
	facets?: Answer<TracesFacets> | undefined
	/** The window the page resolves; default the twelve hours up to the fixture's now. */
	window?: TimeWindowFixture | undefined
	/** The window's traces by root state; default 2 of 8 with no stored root. */
	rootCounts?: Answer<TraceRootCounts> | undefined
	/** `absent`: the org never sent traces. Default present, last seen an hour before now. */
	presence?: "present" | "absent" | "never" | undefined
	views?: ReadonlyArray<SavedView> | undefined
	/** The peeked trace's reads. */
	trace?: TraceFixture | undefined
}>

const presenceOf = (presence: TracesListFixture["presence"]) =>
	presence === "never"
		? Effect.never
		: Effect.succeed({
				traces:
					presence === "absent"
						? { status: "absent" as const, lastSeenMs: null }
						: { status: "present" as const, lastSeenMs: Num.subtract(FIXTURE_NOW, 3_600_000) },
			})

const SAVED_VIEW_WRITES = [
	CreateSavedView,
	RenameSavedView,
	UpdateSavedViewState,
	SetSavedViewVisibility,
	DeleteSavedView,
]

const tracesListData = (fixture: TracesListFixture) =>
	Layer.mergeAll(
		ResolveTracesWindow.toLayer(() =>
			Effect.succeed({ window: fixture.window ?? FIXTURE_WINDOW, nowMs: FIXTURE_NOW }),
		),
		ReadTracesFacets.toLayer(() => answer(fixture.facets ?? { ok: FIXTURE_FACETS })),
		ReadTraceRootCounts.toLayer(() => answer(fixture.rootCounts ?? { ok: FIXTURE_ROOT_COUNTS })),
		ListTraces.toLayer(() => answer(fixture.list ?? { ok: FIXTURE_PAGE })),
		ReadSignalPresence.toLayer(() => presenceOf(fixture.presence ?? "present")),
		ReadSpanAttributeKeys.toLayer(() => Effect.succeed({ keys: ["http.route", "db.system"] })),
		ReadResourceAttributeKeys.toLayer(() => Effect.succeed({ keys: ["k8s.pod.name", "host.name"] })),
		ReadWhereKeyValues.toLayer(() => Effect.succeed([])),
		FetchSavedViews.toLayer(({ revision }) =>
			Effect.succeed(
				SavedViewsMessage.CompletedFetchViews({
					revision,
					result: Result.succeed(fixture.views ?? []),
				}),
			),
		),
		...Arr.map(SAVED_VIEW_WRITES, (write) => write.toLayer(() => Effect.never)),
		traceFixtureData(fixture.trace ?? {}),
		setupPromptFixture(),
	)

/** Every service the list page needs, app requests dropped: no root to answer them. */
export const tracesListFixtureLayer = (fixture: TracesListFixture = {}) =>
	Layer.mergeAll(tracesListData(fixture), silentAppRequests)

/** The data with the real app requests, for the shell lab's island. */
export const tracesListIslandLayers = (fixture: TracesListFixture = {}) =>
	[tracesListData(fixture), ...appRequestsLayer] as const

export const tracesListFixtureProps = (
	search: typeof TracesSearch.Type,
	pinnedNamespace: string | null = null,
	media: MediaFlags = DESKTOP_MEDIA,
) => ({
	search,
	context: { ...fixtureNativeContext({ orgId: "org_parity", timeZone: "UTC" }), pinnedNamespace },
	media,
})
