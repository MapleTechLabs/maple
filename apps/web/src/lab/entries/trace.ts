// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import { SpanId, TraceId } from "@maple/domain"
import type { SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import type { SpanDetail, SpanEventData } from "@maple/views/traces/trace-source"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import { defineNativePage } from "../../island"
import {
	FIXTURE_CHARGE,
	FIXTURE_DB,
	FIXTURE_FAILURE,
	FIXTURE_LINKED_FROM,
	FIXTURE_OTEL_DETAIL,
	FIXTURE_TRACE,
	FIXTURE_TRACE_DATA,
	FIXTURE_TRUNCATED_TRACE,
	type TraceFixture,
	traceIslandLayers,
} from "../../pages/traces/fixtures"
import { tracePageSpec } from "../../pages/traces/trace"
import { TracePageNoDeps } from "../../pages/traces/TracePage"
import { AppRoute } from "../../route"
import type { TraceSearch } from "../../route/search"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"
import { PROFILES_PROFILE } from "../service-profiles-fixture"
import { RICH_TRACE } from "@maple/views/fixtures/trace-fixture"

// `/lab/trace?item=<state>`: one trace's page (Effect UI) inside the real shell, over fixtures.

const ITEMS = [
	"timeline",
	"waterfall",
	"flow",
	"span-selected",
	"span-otel",
	"span-linked-from",
	"span-truncated",
	"span-flags",
	"truncated",
	"truncated-uncounted",
	"span-profile",
	"effect-ui",
	"effect-ui-navigation",
	"effect-ui-command",
	"effect-ui-superseded",
	"effect-ui-unmounted",
	"effect-ui-gave-up",
	"effect-ui-failed",
	"effect-ui-slow",
	"loading",
	"failed",
	"not-found",
	"invalid-id",
] as const
type Item = (typeof ITEMS)[number]

type State = Readonly<{ search: typeof TraceSearch.Type; id: string; fixture: TraceFixture }>

const LINKED: TraceFixture = { logsCount: { ok: 12 }, replay: { ok: "session-1" }, productEvents: { ok: [] } }

// Checkout handler stacks scaled to one ~34 ms span, for the span panel's Profile tab.
const CHECKOUT_SPAN_STACKS = Arr.map(
	Arr.filter(PROFILES_PROFILE.stacks, (row) => row.frames.includes("submitCheckout")),
	(row) => ({ ...row, value: Num.round(Num.divideUnsafe(row.value, 1000), 0) }),
)
const CHECKOUT_SPAN_PROFILE = {
	sampleType: PROFILES_PROFILE.sampleType,
	sampleUnit: PROFILES_PROFILE.sampleUnit,
	totalValue: Arr.reduce(CHECKOUT_SPAN_STACKS, 0, (sum, row) => Num.sum(sum, row.value)),
	stacks: CHECKOUT_SPAN_STACKS,
}
const PROFILED_FIXTURE: TraceFixture = {
	...LINKED,
	spanProfile: () => Option.some(CHECKOUT_SPAN_PROFILE),
}

// An Effect UI app's page load as a story: a query, a search a newer run replaced, a save that
// refetched, an archive whose refetch never came, a poll its component's unmount stopped, a
// failed export and a slow update.
const UI_TRACE = Schema.decodeSync(TraceId)("9b1e7c2d4f6a8b0c1d2e3f4a5b6c7d8e")
const uiId = (id: string) => Str.padEnd(16, "0")(id)
const uiTime = (offsetMs: number) =>
	`2026-10-01 11:43:${Num.sum(32, Math.floor(Num.divideUnsafe(offsetMs, 1000)))}.${Str.padStart(3, "0")(`${Num.remainder(offsetMs, 1000)}`)}`
const uiSpan = (
	id: string,
	name: string,
	service: string,
	offsetMs: number,
	durationMs: number,
	attrs: Record<string, string>,
	children: ReadonlyArray<SpanNodeData> = [],
	kind = "Internal",
	depth = 0,
): SpanNodeData => ({
	traceId: UI_TRACE,
	spanId: Schema.decodeSync(SpanId)(uiId(id)),
	parentSpanId: "",
	spanName: name,
	serviceName: service,
	spanKind: kind,
	durationMs,
	startTime: uiTime(offsetMs),
	statusCode: "Ok",
	statusMessage: "",
	spanAttributes: attrs,
	resourceAttributes: { "telemetry.sdk.name": "@maple-dev/effect-sdk", "process.runtime.name": "browser" },
	children: Arr.map(children, (child) => ({
		...child,
		parentSpanId: uiId(id),
		depth: Num.increment(depth),
	})),
	depth,
})
const failed = (node: SpanNodeData, message: string): SpanNodeData => ({
	...node,
	statusCode: "Error",
	statusMessage: message,
})
/** Sets each node's depth and parents every child to its node, inline children included. */
const nest = (node: SpanNodeData, depth: number): SpanNodeData => ({
	...node,
	depth,
	children: Arr.map(node.children, (child) =>
		nest({ ...child, parentSpanId: node.spanId }, Num.increment(depth)),
	),
})
const http = (
	id: string,
	method: string,
	route: string,
	offsetMs: number,
	durationMs: number,
	status = "200",
) =>
	uiSpan(
		id,
		`${method} ${route}`,
		"acme-web",
		offsetMs,
		durationMs,
		{ "http.request.method": method, "http.route": route, "http.response.status_code": status },
		[],
		"Client",
	)
type Source = readonly [kind: string, name?: string]
const sourceAttrs = ([kind, name]: Source): Record<string, string> =>
	name === undefined
		? { "maple.effect_ui.source": kind }
		: { "maple.effect_ui.source": kind, "maple.effect_ui.source_name": name }
/** A Command's attributes: the message that issued it, where that came from and how it ended. */
const commandAttrs = (
	message: string,
	source: Source,
	component: string,
	rest: Record<string, string>,
): Record<string, string> => ({
	"maple.effect_ui.command.mode": "switch",
	"maple.effect_ui.message": message,
	"maple.effect_ui.path": `/OrdersPage/OrderDetail/${component}`,
	...sourceAttrs(source),
	...rest,
})
const ROOT_ID = "a0000001"
const COMMAND_ID = "c0ffee01"
const SUPERSEDED_ID = "c0ffee02"
const SEARCH_ID = "c0ffee03"
const GAVE_UP_ID = "c0ffee04"
const UNMOUNTED_ID = "c0ffee05"
const FAILED_ID = "c0ffee06"
const SLOW_ID = "51010001"
const UI_ROOT = nest(
	uiSpan(
		ROOT_ID,
		"pageload OrderDetail",
		"acme-web",
		0,
		2600,
		{
			"url.path": "/orders/ord_42",
			"maple.pageload.response_start_ms": "92",
			"maple.pageload.response_end_ms": "180",
			"maple.pageload.init_ms": "420",
		},
		[
			uiSpan(
				"a0000002",
				"orders",
				"acme-web",
				430,
				150,
				{ "maple.effect_ui.query.trigger": "watch", "maple.effect_ui.query.restart": "false" },
				[
					{
						...http("a0000003", "GET", "/api/orders/:id", 432, 140),
						children: [
							uiSpan(
								"a0000004",
								"SELECT shop.orders",
								"orders-api",
								470,
								60,
								{ "db.system.name": "postgresql" },
								[],
								"Client",
							),
						],
					},
				],
			),
			uiSpan(
				UNMOUNTED_ID,
				"PollStock",
				"acme-web",
				440,
				1960,
				commandAttrs("init", ["Mount"], "StockBadge", {
					"maple.effect_ui.arg.sku": "sku_981",
					"maple.effect_ui.command.outcome": "Interrupted",
					"maple.effect_ui.command.interrupt_reason": "unmount",
					"maple.effect_ui.command.result": "PolledStock",
				}),
			),
			uiSpan(
				SUPERSEDED_ID,
				"SearchCustomers",
				"acme-web",
				900,
				60,
				commandAttrs("ChangedSearch", ["DomEvent", "input"], "CustomerPicker", {
					"maple.effect_ui.arg.term": "ac",
					"maple.effect_ui.command.outcome": "Interrupted",
					"maple.effect_ui.command.interrupt_reason": "switch",
				}),
				[http("a0000007", "GET", "/api/customers", 902, 58, "0")],
			),
			uiSpan(
				SEARCH_ID,
				"SearchCustomers",
				"acme-web",
				960,
				120,
				commandAttrs("ChangedSearch", ["DomEvent", "input"], "CustomerPicker", {
					"maple.effect_ui.arg.term": "acme",
					"maple.effect_ui.command.outcome": "Completed",
					"maple.effect_ui.command.result": "LoadedCustomers",
				}),
				[http("a0000008", "GET", "/api/customers", 962, 112)],
			),
			uiSpan(
				COMMAND_ID,
				"SaveOrder",
				"acme-web",
				1500,
				142,
				commandAttrs("ClickedSave", ["DomEvent", "click"], "OrderForm", {
					"maple.effect_ui.arg.orderId": "ord_42",
					"maple.effect_ui.arg.note": "[redacted]",
					"maple.effect_ui.command.outcome": "Completed",
					"maple.effect_ui.command.result": "SavedOrder",
					"maple.effect_ui.command.wait": "settled",
				}),
				[
					http("a0000006", "POST", "/api/orders/:id", 1502, 44),
					uiSpan(
						"a0000009",
						"orders",
						"acme-web",
						1550,
						90,
						{
							"maple.effect_ui.query.trigger": "invalidation",
							"maple.effect_ui.query.restart": "true",
						},
						[http("a000000a", "GET", "/api/orders/:id", 1552, 86)],
					),
				],
			),
			uiSpan(
				GAVE_UP_ID,
				"ArchiveOrder",
				"acme-web",
				1800,
				40,
				commandAttrs("ClickedArchive", ["DomEvent", "click"], "OrderForm", {
					"maple.effect_ui.arg.orderId": "ord_42",
					"maple.effect_ui.command.outcome": "Completed",
					"maple.effect_ui.command.result": "ArchivedOrder",
					"maple.effect_ui.command.wait": "budget",
					"maple.effect_ui.command.outstanding": '["orders","order-totals"]',
				}),
				[http("a000000b", "POST", "/api/orders/:id/archive", 1802, 36)],
			),
			failed(
				uiSpan(
					FAILED_ID,
					"ExportOrder",
					"acme-web",
					2100,
					80,
					commandAttrs("ClickedExport", ["DomEvent", "click"], "OrderToolbar", {
						"maple.effect_ui.arg.format": "csv",
						"maple.effect_ui.command.outcome": "Failed",
					}),
					[
						failed(
							http("a000000c", "POST", "/api/exports", 2102, 76, "503"),
							"503 Service Unavailable",
						),
					],
				),
				"ExportUnavailable: the export service answered 503",
			),
		],
	),
	0,
)
const SLOW = uiSpan(SLOW_ID, "effect_ui.update", "acme-web", 1510, 41, {
	"maple.effect_ui.phase": "Update",
	"maple.effect_ui.duration_ms": "41.5",
	"maple.effect_ui.threshold_ms": "16",
	"maple.effect_ui.component": "OrderTable",
	"maple.effect_ui.path": "/OrdersPage/OrderTable",
	"maple.effect_ui.message": "ChangedFilter",
})
const flatten = (node: SpanNodeData): ReadonlyArray<SpanNodeData> => [
	node,
	...Arr.flatMap(node.children, flatten),
]
const UI_SPANS = [...flatten(UI_ROOT), SLOW]
const UI_TRACE_DATA: TraceData = {
	traceId: UI_TRACE,
	spans: UI_SPANS,
	rootSpans: [UI_ROOT, SLOW],
	totalDurationMs: 2600,
	traceStartTime: uiTime(0),
}

/** A message event as the SDK writes it, `offsetMs` into the span that started at `spanStartMs`. */
const sent = (
	spanStartMs: number,
	offsetMs: number,
	message: string,
	source: Source,
	component: string,
): SpanEventData => ({
	name: message,
	timestamp: uiTime(Num.sum(spanStartMs, offsetMs)),
	offsetMs,
	attributes: {
		"maple.effect_ui.event": "message",
		"maple.effect_ui.message": message,
		...sourceAttrs(source),
		"maple.effect_ui.component": component,
	},
})
// A navigation carries the messages no Command sent; a Command the ones it sent itself.
const UI_EVENTS = new Map<string, ReadonlyArray<SpanEventData>>([
	[
		uiId(ROOT_ID),
		[
			sent(0, 582, "GotOrders", ["Query", "orders"], "OrderDetail"),
			sent(0, 900, "ChangedSearch", ["DomEvent", "input"], "CustomerPicker"),
			sent(0, 960, "ChangedSearch", ["DomEvent", "input"], "CustomerPicker"),
			sent(0, 1240, "ReceivedStockLevel", ["Subscription", "stock-levels"], "StockBadge"),
			sent(0, 1500, "ClickedSave", ["DomEvent", "click"], "OrderForm"),
			sent(0, 1640, "GotOrders", ["Query", "orders"], "OrderDetail"),
			sent(0, 1800, "ClickedArchive", ["DomEvent", "click"], "OrderForm"),
			sent(0, 2100, "ClickedExport", ["DomEvent", "click"], "OrderToolbar"),
			sent(0, 2181, "FailedExport", ["Failure"], "OrderToolbar"),
			sent(0, 2400, "ClickedHideStock", ["DomEvent", "click"], "OrderDetail"),
		],
	],
	[
		uiId(COMMAND_ID),
		[
			sent(1500, 4, "ValidatedOrder", ["Command", "SaveOrder"], "OrderForm"),
			sent(1500, 47, "SavedOrder", ["Command", "SaveOrder"], "OrderForm"),
		],
	],
	[uiId(SEARCH_ID), [sent(960, 118, "LoadedCustomers", ["Command", "SearchCustomers"], "CustomerPicker")]],
	[uiId(GAVE_UP_ID), [sent(1800, 39, "ArchivedOrder", ["Command", "ArchiveOrder"], "OrderForm")]],
	[
		uiId(UNMOUNTED_ID),
		[
			sent(440, 310, "PolledStock", ["Command", "PollStock"], "StockBadge"),
			sent(440, 1012, "PolledStock", ["Command", "PollStock"], "StockBadge"),
			sent(440, 1715, "PolledStock", ["Command", "PollStock"], "StockBadge"),
		],
	],
])
const UI_FIXTURE: TraceFixture = {
	...LINKED,
	hierarchy: { ok: UI_TRACE_DATA },
	spanDetail: (request) =>
		Option.map(
			Arr.findFirst(UI_SPANS, (span) => span.spanId === request.spanId),
			(span) => ({
				spanAttributes: span.spanAttributes,
				resourceAttributes: span.resourceAttributes,
				events: UI_EVENTS.get(span.spanId) ?? [],
			}),
		),
}
/** The failed database call with the flags and dropped counts its detail read returns. */
const fidelityState = (
	fidelity: Pick<
		SpanDetail,
		"flags" | "droppedAttributesCount" | "droppedEventsCount" | "droppedLinksCount"
	>,
): State => ({
	search: { view: "waterfall", spanId: FIXTURE_DB.spanId },
	id: FIXTURE_TRACE,
	fixture: {
		...LINKED,
		spanDetail: (request) =>
			request.spanId === FIXTURE_DB.spanId
				? Option.some({ ...FIXTURE_OTEL_DETAIL, ...fidelity })
				: Option.none(),
	},
})

const uiState = (id: string): State => ({
	search: { view: "waterfall", spanId: uiId(id) },
	id: UI_TRACE,
	fixture: UI_FIXTURE,
})

const stateOf = (item: Item, _data: LabData): State => {
	switch (item) {
		case "timeline":
			return { search: {}, id: FIXTURE_TRACE, fixture: LINKED }
		case "waterfall":
			return { search: { view: "waterfall" }, id: FIXTURE_TRACE, fixture: LINKED }
		case "flow":
			return { search: { view: "flow" }, id: FIXTURE_TRACE, fixture: LINKED }
		case "span-selected":
			return {
				search: { view: "waterfall", spanId: FIXTURE_DB.spanId },
				id: FIXTURE_TRACE,
				fixture: LINKED,
			}
		case "span-otel":
			return {
				search: { view: "waterfall", spanId: FIXTURE_DB.spanId },
				id: FIXTURE_TRACE,
				fixture: {
					...LINKED,
					spanDetail: (request) =>
						request.spanId === FIXTURE_DB.spanId
							? Option.some(FIXTURE_OTEL_DETAIL)
							: Option.none(),
				},
			}
		case "span-linked-from":
			return {
				search: { view: "waterfall", spanId: FIXTURE_DB.spanId },
				id: FIXTURE_TRACE,
				fixture: {
					...LINKED,
					spanDetail: (request) =>
						request.spanId === FIXTURE_DB.spanId
							? Option.some(FIXTURE_OTEL_DETAIL)
							: Option.none(),
					spanLinkedFrom: (request) =>
						request.spanId === FIXTURE_DB.spanId
							? FIXTURE_LINKED_FROM
							: { spans: [], truncated: false },
				},
			}
		case "span-truncated":
			// Past the SDK's limits: sampled, entered from another process, and cut short.
			return fidelityState({
				flags: 0x301,
				droppedAttributesCount: 12,
				droppedEventsCount: 3,
				droppedLinksCount: 1,
			})
		case "span-flags":
			// Recorded with the sampled flag clear, nothing dropped.
			return fidelityState({
				flags: 0x300,
				droppedAttributesCount: 0,
				droppedEventsCount: 0,
				droppedLinksCount: 0,
			})
		case "truncated":
			return {
				search: { view: "waterfall" },
				id: FIXTURE_TRACE,
				fixture: { ...LINKED, hierarchy: { ok: FIXTURE_TRUNCATED_TRACE } },
			}
		case "truncated-uncounted":
			return {
				search: { view: "waterfall" },
				id: FIXTURE_TRACE,
				fixture: {
					...LINKED,
					hierarchy: { ok: { ...FIXTURE_TRUNCATED_TRACE, totalSpanCount: undefined } },
				},
			}
		case "span-profile":
			return {
				search: { view: "waterfall", spanId: FIXTURE_CHARGE.spanId },
				id: FIXTURE_TRACE,
				fixture: PROFILED_FIXTURE,
			}
		case "effect-ui":
			return { search: { view: "waterfall" }, id: UI_TRACE, fixture: UI_FIXTURE }
		case "effect-ui-navigation":
			return uiState(ROOT_ID)
		case "effect-ui-command":
			return uiState(COMMAND_ID)
		case "effect-ui-superseded":
			return uiState(SUPERSEDED_ID)
		case "effect-ui-unmounted":
			return uiState(UNMOUNTED_ID)
		case "effect-ui-gave-up":
			return uiState(GAVE_UP_ID)
		case "effect-ui-failed":
			return uiState(FAILED_ID)
		case "effect-ui-slow":
			return uiState(SLOW_ID)
		case "loading":
			return { search: {}, id: FIXTURE_TRACE, fixture: { hierarchy: "never" } }
		case "failed":
			return { search: {}, id: FIXTURE_TRACE, fixture: { hierarchy: { fail: FIXTURE_FAILURE } } }
		case "not-found":
			return {
				search: {},
				id: FIXTURE_TRACE,
				fixture: { hierarchy: { ok: { ...FIXTURE_TRACE_DATA, spans: [], rootSpans: [] } } },
			}
		case "invalid-id":
			return { search: {}, id: "not-a-trace", fixture: {} }
	}
}

export const lab = nativeShellLab("Trace", {
	path: "/lab/trace",
	items: ITEMS,
	route: AppRoute.Trace({ traceId: FIXTURE_TRACE, search: {} }),
	orgId: "org_lab_trace",
	page: (item, data) => {
		const state = stateOf(item, data)
		// The worst case: every kind of row the waterfall draws, twelve levels deep.
		const fixture: TraceFixture =
			data === "worst" && state.fixture.hierarchy === undefined
				? { ...state.fixture, hierarchy: { ok: RICH_TRACE } }
				: state.fixture
		return defineNativePage(
			"TraceDetail",
			TracePageNoDeps.pipe(Component.provide([...traceIslandLayers(fixture)])),
			{
				...tracePageSpec,
				props: (_route, envelope) => ({ traceId: state.id, search: state.search, ...envelope }),
			},
		)
	},
})
