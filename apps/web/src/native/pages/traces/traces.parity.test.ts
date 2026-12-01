// Baselines: the Foldkit traces pages' HTML per state, written while they still render, for the
// Effect UI port to be held to (`__parity__/<state>.html`).
import { OrgId, SpanId, TraceId } from "@maple/domain"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { foldkitHtml } from "@maple/views/parity/render"
import type { SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import * as Dialog from "@maple/views/ui/dialog"
import { Array as Arr, Effect, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { savedView, viewsDriver } from "../../../page/kit/saved-views/test-views"
import type * as SavedViews from "../../../page/kit/saved-views"
import { Message as DetailMessage } from "../../../page/traces/detail/message"
import type { Model as DetailModel } from "../../../page/traces/detail/model"
import {
	init as detailInit,
	routeChanged as detailRouteChanged,
	update as detailUpdate,
} from "../../../page/traces/detail/update"
import { view as detailView } from "../../../page/traces/detail/view"
import { Message } from "../../../page/traces/list/message"
import type { Model, TraceRow, TracesFacets, TracesPage } from "../../../page/traces/list/model"
import { init, routeChanged, update } from "../../../page/traces/list/update"
import { view } from "../../../page/traces/list/view"

const orgId = Schema.decodeSync(OrgId)("org_parity")
const CONTEXT: PageContext = { orgId, pinnedNamespace: null, timeZone: "UTC" }
const PINNED: PageContext = { ...CONTEXT, pinnedNamespace: "shop" }
const WINDOW = { startTime: "2026-10-01 00:00:00", endTime: "2026-10-01 12:00:00" }
const NOW = Date.parse("2026-10-01T12:00:00Z")
const FAILURE = toLoadFailure(new Error("The warehouse is unreachable"))

type Search = Parameters<typeof init>[0]["search"]

// --- the list -------------------------------------------------------------------------------------

const row = (index: number, overrides: Partial<TraceRow> = {}): TraceRow => ({
	traceId: Str.padStart(32, "0")(index.toString(16)),
	spanId: `span-${index}`,
	isRootSpan: true,
	startTime: `2026-10-01 11:5${index % 10}:00`,
	durationMs: 40 + index * 37,
	spanCount: 3 + index,
	services: index % 2 === 0 ? ["storefront"] : ["storefront", "checkout"],
	rootSpanName: index % 3 === 0 ? "POST /api/checkout" : "GET /cart",
	rootName: index % 3 === 0 ? "POST /api/checkout" : "GET /cart",
	rootKind: "Server",
	rootAttributes: { "http.method": index % 3 === 0 ? "POST" : "GET" },
	httpStatusCode: index === 2 ? 500 : 200,
	hasError: index === 2,
	...overrides,
})

const PAGE: TracesPage = { rows: Arr.map(Arr.range(1, 8), (i) => row(i)), scannedCount: 8, hiddenCount: 0 }
const EMPTY_PAGE: TracesPage = { rows: [], scannedCount: 0, hiddenCount: 0 }

const FACETS: TracesFacets = {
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

const step = (context: PageContext) => (model: Model, message: Message) =>
	update(model, message, context).model

const listHtml = (model: Model, context: PageContext) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

/** Entered on `search`, its window resolved: every read in flight. */
const windowed = (search: Search = {}, context: PageContext = CONTEXT): Model =>
	step(context)(
		init({ search }, context).model,
		Message.CompletedResolveWindow({ window: WINDOW, nowMs: NOW, mode: "Load", timeZone: "UTC" }),
	)

type Answers = Readonly<{
	first?: Result.Result<TracesPage, typeof FAILURE>
	facets?: Result.Result<TracesFacets, typeof FAILURE>
	presence?: "present" | "absent"
}>

/** The virtualizer's window over the first `count` rows, as the browser reports it. */
const virtualWindow = (count: number) =>
	Message.ChangedVirtualWindow({
		rows: Arr.map(Arr.range(0, Math.max(0, count - 1)), (index) => ({
			index,
			start: index * 44,
			end: (index + 1) * 44,
		})),
		totalSize: count * 44,
	})

const answered = (model: Model, answers: Answers, context: PageContext = CONTEXT): Model =>
	Arr.reduce(
		[
			...(answers.facets === undefined
				? []
				: [Message.CompletedFetchFacets({ key: model.facets.key ?? "", result: answers.facets })]),
			...(answers.first === undefined
				? []
				: [
						Message.CompletedFetchFirstPage({
							key: model.firstPage.key ?? "",
							result: answers.first,
						}),
						virtualWindow(
							Result.isSuccess(answers.first) ? answers.first.success.rows.length : 0,
						),
					]),
			...(answers.presence === undefined
				? []
				: [
						Message.CompletedLoadSignalPresence({
							result: Result.succeed({
								traces:
									answers.presence === "absent"
										? { status: "absent", lastSeenMs: null }
										: { status: "present", lastSeenMs: NOW - 3_600_000 },
							}),
						}),
					]),
		],
		model,
		step(context),
	)

const LOADED: Answers = { first: Result.succeed(PAGE), facets: Result.succeed(FACETS), presence: "present" }

const FILTERED: Search = {
	services: ["checkout"],
	hasError: true,
	minDurationMs: 100,
	maxDurationMs: 2000,
	excludedHttpMethods: ["OPTIONS"],
	whereClause: 'service.name = "checkout" AND has_error = true',
	rootOnly: true,
}

const views = viewsDriver((model: Model, message: SavedViews.Message) =>
	update(model, Message.GotSavedViewsMessage({ message }), CONTEXT),
)

// --- the detail -------------------------------------------------------------------------------------

const TRACE = "6843a8853182b32339b2dd5120d423f2"
const traceId = Schema.decodeSync(TraceId)(TRACE)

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

const DB = span(
	"0f5ad6f96a94c689",
	"SELECT shop.payments",
	"checkout",
	"2026-10-01 11:43:32.441",
	62,
	[],
	2,
	true,
)
const CHARGE = span("1a2b3c4d5e6f7081", "charge", "checkout", "2026-10-01 11:43:32.431", 84, [DB], 1)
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
const TRACE_DATA: TraceData = {
	traceId,
	spans: [ROOT, CART, CHARGE, DB],
	rootSpans: [ROOT],
	totalDurationMs: 120,
	traceStartTime: "2026-10-01 11:43:32.411",
}

type DetailSearch = Parameters<typeof detailInit>[0]["search"]

const dstep = (model: DetailModel, message: DetailMessage) => detailUpdate(model, message, CONTEXT).model

const detailEntered = (search: DetailSearch = {}, id = TRACE): DetailModel =>
	dstep(
		detailInit({ traceId: id, search }, CONTEXT).model,
		DetailMessage.CompletedReadClock({ nowMs: NOW }),
	)

const detailLoaded = (search: DetailSearch = {}): DetailModel => {
	const start = detailEntered(search)
	return Arr.reduce(
		[
			DetailMessage.CompletedFetchHierarchy({
				key: start.hierarchy.key ?? "",
				result: Result.succeed(TRACE_DATA),
			}),
		],
		start,
		dstep,
	)
}

const detailHtml = (model: DetailModel) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view: detailView,
			viewInputs: { context: CONTEXT },
			toParentMessage: (m) => m,
		}),
	)

/** The trace page moved to a new search (a span selected, another view), as the route does. */
const detailRouted = (model: DetailModel, search: DetailSearch): DetailModel =>
	detailRouteChanged(model, { traceId: TRACE, search }, CONTEXT).model

// Highlighted code is drawn once the highlighter loaded.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("traces baselines", () => {
	it("draws every list state", async () => {
		const loaded = answered(windowed(), LOADED)
		const states: ReadonlyArray<readonly [string, Model, PageContext]> = [
			["loading", windowed(), CONTEXT],
			["never-received", answered(windowed(), { presence: "absent" }), CONTEXT],
			["presence-unknown-empty", answered(windowed(), { first: Result.succeed(EMPTY_PAGE) }), CONTEXT],
			["loaded", loaded, CONTEXT],
			["filtered", answered(windowed(FILTERED), LOADED), CONTEXT],
			[
				"empty",
				answered(windowed(), {
					first: Result.succeed(EMPTY_PAGE),
					facets: Result.succeed({ ...FACETS, services: [], spanNames: [], errorCount: 0 }),
					presence: "present",
				}),
				CONTEXT,
			],
			[
				"empty-filtered",
				answered(windowed({ services: ["nowhere"], excludedServices: ["storefront"] }), {
					first: Result.succeed(EMPTY_PAGE),
					facets: Result.succeed(FACETS),
					presence: "present",
				}),
				CONTEXT,
			],
			[
				"failed",
				answered(windowed(), {
					first: Result.fail(FAILURE),
					facets: Result.fail(FAILURE),
					presence: "present",
				}),
				CONTEXT,
			],
			["facets-failed", answered(windowed(), { ...LOADED, facets: Result.fail(FAILURE) }), CONTEXT],
			["pinned", answered(windowed({}, PINNED), LOADED, PINNED), PINNED],
			["custom-range", answered(windowed({ ...WINDOW }), LOADED), CONTEXT],
			[
				"sorted-duration",
				answered(windowed({ sortBy: "durationMs", sortDir: "desc" }), LOADED),
				CONTEXT,
			],
			[
				"hidden-noise",
				answered(windowed({ hideNoise: true }), {
					...LOADED,
					first: Result.succeed({ ...PAGE, scannedCount: 12, hiddenCount: 4 }),
				}),
				CONTEXT,
			],
			[
				"advanced-open",
				step(CONTEXT)(
					answered(windowed({ whereClause: 'service.name = "checkout"' }), LOADED),
					Message.ClickedAdvancedFilter(),
				),
				CONTEXT,
			],
			[
				"saved-view",
				views.listed(answered(windowed({ hasError: true, timePreset: "1h" }), LOADED), [
					savedView("traces", "0b", "Failing requests", {
						search: { hasError: true, timePreset: "1h" },
					}),
				]),
				CONTEXT,
			],
		]
		await Promise.all(
			Arr.map(states, async ([name, model, context]) =>
				expect(await listHtml(model, context)).toMatchFileSnapshot(`__parity__/list-${name}.html`),
			),
		)
	})

	it("draws the list with the peek sheet open on a trace", async () => {
		const base = answered(windowed(), LOADED)
		const peekSearch: Search = { peek: PAGE.rows[0]?.traceId ?? "", peekRow: "0" }
		const opened = routeChanged(base, { search: peekSearch }, CONTEXT).model
		const peek = opened.peek
		const answeredPeek =
			peek === null
				? opened
				: step(CONTEXT)(
						opened,
						Message.GotPeekMessage({
							message: DetailMessage.CompletedFetchHierarchy({
								key: peek.hierarchy.key ?? "",
								result: Result.succeed(TRACE_DATA),
							}),
						}),
					)
		// Settled open, as the browser shows it once the entry transition ran.
		const settled = {
			...answeredPeek,
			peekDialog: Dialog.init(answeredPeek.peekDialog.id, "sheet", { isOpen: true }),
		}
		await expect(await listHtml(settled, CONTEXT)).toMatchFileSnapshot("__parity__/list-peek.html")
	})

	it("draws every detail state", async () => {
		const loaded = detailLoaded()
		const states: ReadonlyArray<readonly [string, DetailModel]> = [
			["loading", detailEntered()],
			["not-a-trace-id", detailEntered({}, "  ")],
			[
				"failed",
				dstep(
					detailEntered(),
					DetailMessage.CompletedFetchHierarchy({
						key: detailEntered().hierarchy.key ?? "",
						result: Result.fail(FAILURE),
					}),
				),
			],
			[
				"not-found",
				dstep(
					detailEntered(),
					DetailMessage.CompletedFetchHierarchy({
						key: detailEntered().hierarchy.key ?? "",
						result: Result.succeed({ ...TRACE_DATA, spans: [], rootSpans: [] }),
					}),
				),
			],
			["timeline", loaded],
			["waterfall", detailRouted(loaded, { view: "waterfall" })],
			["waterfall-span-selected", detailRouted(loaded, { view: "waterfall", spanId: DB.spanId })],
			["timeline-span-selected", detailRouted(loaded, { view: "timeline", spanId: DB.spanId })],
			["flow", detailRouted(loaded, { view: "flow" })],
		]
		await Promise.all(
			Arr.map(states, async ([name, model]) =>
				expect(await detailHtml(model)).toMatchFileSnapshot(`__parity__/detail-${name}.html`),
			),
		)
	})
})
