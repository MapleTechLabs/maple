// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope, Stream } from "effect"
import { describe, expect, it } from "vitest"
import { toLoadFailure } from "../../data/load-failure"
import { FIXTURE_START, spanIdOf, spanNode } from "../../fixtures/trace-fixture"
import type { SpanDetail, SpanProfile } from "../../traces/trace-source"
import { Tabs, TabsEvents } from "../Tabs"
import {
	SpanPanel,
	SpanPanelEvents,
	SpanPanelMessage,
	type SpanPanelProps,
	WaitSpanCopyStatus,
	WriteSpanClipboard,
} from "./SpanPanel"
import { cachedThenFetched } from "./SpanQueries"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
const text = Locator.text

const SPAN = spanNode("api", 1, [spanNode("child", 2)], {
	spanName: "GET /orders",
	serviceName: "api",
	parentSpanId: spanIdOf("root"),
	spanAttributes: { "http.route": "/orders" },
	resourceAttributes: { "service.name": "api" },
	durationMs: 40,
})

const PROPS: SpanPanelProps = {
	span: SPAN,
	traceStartTime: FIXTURE_START,
	totalDurationMs: 120,
	timeZone: "UTC",
	canFilterAttributes: true,
	hasInfrastructureTab: false,
}

const DETAIL: SpanDetail = {
	spanAttributes: { "http.route": "/orders", "db.statement": "select 1" },
	resourceAttributes: { "service.name": "api", "host.name": "web-1" },
	events: [],
}
const PROFILE: SpanProfile = {
	sampleType: "cpu",
	sampleUnit: "nanoseconds",
	totalValue: 50_000_000,
	stacks: [{ frames: ["main", "work"], files: ["/a.ts", "/a.ts"], lines: [1, 2], value: 50_000_000 }],
}
const FAILURE = toLoadFailure("boom")

/** A panel whose reads stay in flight, for steps that are not about them. */
const pending = (props: SpanPanelProps = PROPS) =>
	Effect.map(HtmlScene.make(SpanPanel, props), (s) =>
		s.keepPending("detail").keepPending("logs").keepPending("profile").keepPending("linkedFrom"),
	)

describe("span panel", () => {
	it("shows skeletons while the full attributes load, then the source's maps", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.expect(text("db.statement"))
					.toBeAbsent()
					.expect(Locator.attr("data-slot", "skeleton"))
					.toHaveCount(4)
					.loaded("detail", Option.some(DETAIL))
					.expect(text("db.statement"))
					.toExist()
					.expect(text("host.name"))
					.toExist()
			}),
		))

	it("a span the source has no row for falls back to the trace's trimmed attributes", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded("detail", Option.none())
					.expect(text("http.route"))
					.toExist()
					.expect(text("db.statement"))
					.toBeAbsent()
			}),
		))

	it("a span missing from the trace shows its trimmed attributes at once", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(SpanPanel, { ...PROPS, span: { ...SPAN, isMissing: true } })
				s.keepPending("logs")
					.expect(text("http.route"))
					.toExist()
					.expect(Locator.attr("data-slot", "skeleton"))
					.toHaveCount(0)
			}),
		))

	it("close and the parent span link ask the page", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.click(role("button", { name: "Close span details" }))
					.emitted(SpanPanelEvents.RequestedClose())
					.click(Locator.attr("title", "Select the parent span"))
					.emitted(SpanPanelEvents.RequestedSpan({ spanId: spanIdOf("root") }))
			}),
		))

	it("the Logs tab counts the logs; a row asks the page to open that log, an empty list explains why", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				const logs = [
					{ key: "l1", timestamp: FIXTURE_START, severityText: "ERROR", body: "failed to load" },
				]
				s.loaded("logs", logs)
					.childEmit(Tabs, TabsEvents.Selected({ value: "logs" }))
					.expect(text("failed to load"))
					.toExist()
					.click(text("failed to load"))
					.emitted(SpanPanelEvents.RequestedLog({ key: "l1" }))
					.loaded("logs", [])
					.expect(
						text(
							"No logs carry this span's trace context. Logs link here when your log bridge runs inside the active span.",
						),
					)
					.toExist()
			}),
		))

	it("an attribute's Filter and Exclude ask the page to filter the list", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded("detail", Option.some(DETAIL))
					.click(role("button", { name: "Exclude db.statement = select 1" }))
					.emitted(
						SpanPanelEvents.RequestedAttributeFilter({
							scope: "span",
							key: "db.statement",
							value: "select 1",
							isExclude: true,
						}),
					)
			}),
		))

	it("a value the sender hid shows as redacted, its removed keys as rows, with nothing to filter by", () =>
		expectSteps(
			Effect.gen(function* () {
				const redacted = {
					"http.request.method": "GET",
					"url.full": "https://api.github.com/[REDACTED]?q=[REDACTED]",
					"user.email": "[REDACTED:email]",
					"maple.redacted.keys": '["url.path","url.query","maple_org_id"]',
				}
				const s = yield* pending({
					...PROPS,
					span: { ...SPAN, spanName: "GET", spanKind: "Client", spanAttributes: redacted },
				})
				s.expect(text("path redacted"))
					.toExist()
					.loaded(
						"detail",
						Option.some({
							...DETAIL,
							spanAttributes: redacted,
							events: [
								{
									name: "exception",
									timestamp: "2026-01-01 00:00:00.002",
									offsetMs: 2,
									attributes: {
										"exception.type": "Error",
										"exception.message": "no account for [REDACTED:email]",
										"exception.stacktrace": "at load (/srv/[REDACTED]/accounts.ts:1)",
									},
								},
								{
									name: "cache.miss",
									timestamp: "2026-01-01 00:00:00.001",
									offsetMs: 1,
									attributes: {
										"cache.key": "[REDACTED]",
										"maple.redacted.keys": "db.statement",
									},
								},
							],
						}),
					)
					.expect(Locator.attr("data-slot", "redacted-value"))
					.toHaveCount(8)
					// The stack trace's marker shows as a chip once it is opened.
					.click(text("Stack trace"))
					.expect(Locator.attr("data-slot", "redacted-value"))
					.toHaveCount(9)
					.expect(text("Removed before sending"))
					.toHaveCount(3)
					.expect(text("url.query"))
					.toExist()
					.expect(text("maple.redacted.keys"))
					.toBeAbsent()
					.expect(role("button", { name: /^Filter by user\.email/ }))
					.toBeAbsent()
					// A removed `maple_*` key waits under Maple internal, as in the logs panel.
					.expect(text("maple_org_id"))
					.toBeAbsent()
					.click(role("button", { name: /^Maple internal \(1\)/ }))
					.expect(text("maple_org_id"))
					.toExist()
			}),
		))

	it("copying the span id marks it copied, then idle once the hold ends", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				const spanId = Locator.and(role("button", { name: "Copy value" }), text(SPAN.spanId))
				s.click(spanId)
				expect(s.pending[0]?.command.args).toEqual({
					id: "span-id",
					text: SPAN.spanId,
					generation: 1,
				})
				s.resolve(
					WriteSpanClipboard,
					SpanPanelMessage.SucceededWriteSpanClipboard({ id: "span-id", generation: 1 }),
				)
					.expect(spanId)
					.toHaveAttribute("class", /bg-severity-info-a3/)
					.resolve(
						WaitSpanCopyStatus,
						SpanPanelMessage.CompletedWaitSpanCopyStatus({ id: "span-id", generation: 1 }),
					)
					.expect(spanId)
					.toHaveAttribute("class", /hover:bg-surface-sunken/)
			}),
		))

	it("the Profile tab shows when samples are linked, or the read failed, and not for none", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.expect(role("tab", { name: /Profile/ }))
					.toBeAbsent()
					.loaded("profile", null)
					.expect(role("tab", { name: /Profile/ }))
					.toBeAbsent()
					.loadFailed("profile", FAILURE)
					.childEmit(Tabs, TabsEvents.Selected({ value: "profile" }))
					.expect(text("Couldn't load the profile"))
					.toExist()
					.loaded("profile", PROFILE)
					// The flame graph is its own component; the panel draws the functions table beside it.
					.expect(role("table", { name: "Top functions" }))
					.toExist()
			}),
		))

	it("the Infrastructure tab shows only when the app provides it, and opens on its slot", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending({ ...PROPS, hasInfrastructureTab: true })
				s.expect(role("tab", { name: /Infrastructure/ }))
					.toExist()
					.childEmit(Tabs, TabsEvents.Selected({ value: "infrastructure" }))
					.expect(role("tabpanel"))
					.toExist()
					.expect(text("db.statement"))
					.toBeAbsent()
				const without = yield* pending()
				without.expect(role("tab", { name: /Infrastructure/ })).toBeAbsent()
			}),
		))
})

describe("span panel links, scope and sampling", () => {
	const OTHER_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736"
	const FULL: SpanDetail = {
		...DETAIL,
		links: [
			{
				traceId: OTHER_TRACE,
				spanId: "00f067aa0ba902b7",
				traceState: "vendor=a",
				attributes: { "messaging.operation.type": "process" },
			},
			{ traceId: SPAN.traceId, spanId: spanIdOf("child"), traceState: "", attributes: {} },
		],
		scope: {
			name: "@opentelemetry/instrumentation-http",
			version: "0.57.2",
			schemaUrl: "",
			attributes: { "scope.kind": "library" },
		},
		traceState: "ot=th:e666;rv:8c2a11f0b3d4e5",
		sampleRate: 10,
	}

	it("lists the span's links with their attributes; a link asks the page to open that span", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.expect(text("Links (")).toBeAbsent()
				s.loaded("detail", Option.some(FULL))
					.expect(text("Links (2)"))
					.toExist()
					.expect(text("messaging.operation.type"))
					.toExist()
					.expect(text("vendor=a"))
					.toExist()
					.click(
						role("button", {
							name: `Open linked span 00f067aa0ba902b7 in trace ${OTHER_TRACE}`,
						}),
					)
					.emitted(
						SpanPanelEvents.RequestedLinkedSpan({
							traceId: OTHER_TRACE,
							spanId: "00f067aa0ba902b7",
						}),
					)
					.click(text(SPAN.traceId))
					.emitted(
						SpanPanelEvents.RequestedLinkedSpan({
							traceId: SPAN.traceId,
							spanId: spanIdOf("child"),
						}),
					)
			}),
		))

	const LINKING = {
		traceId: OTHER_TRACE,
		spanId: "b7ad6b7169203331",
		serviceName: "billing-worker",
		spanName: "orders process",
		spanKind: "Consumer",
		startTime: FIXTURE_START,
	}

	it("lists the spans that link to this one; a row asks the page to open that trace at the span", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded("detail", Option.some(DETAIL))
					.expect(text("Linked from ("))
					.toBeAbsent()
					.loaded("linkedFrom", { spans: [LINKING], truncated: false })
					.expect(text("Linked from (1)"))
					.toExist()
					.expect(text("orders process"))
					.toExist()
					.expect(text("billing-worker"))
					.toExist()
					.click(
						role("button", {
							name: `Open linking span b7ad6b7169203331 in trace ${OTHER_TRACE}`,
						}),
					)
					.emitted(
						SpanPanelEvents.RequestedLinkedSpan({
							traceId: OTHER_TRACE,
							spanId: "b7ad6b7169203331",
						}),
					)
			}),
		))

	it("says when more spans link here than it lists", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded("detail", Option.some(DETAIL))
					.loaded("linkedFrom", {
						spans: [LINKING, { ...LINKING, spanId: "b7ad6b7169203332" }],
						truncated: true,
					})
					.expect(text("Linked from (2+)"))
					.toExist()
			}),
		))

	it("has no Linked from section when nothing links here, or when the lookup fails", () =>
		expectSteps(
			Effect.gen(function* () {
				const none = yield* pending()
				none.loaded("detail", Option.some(DETAIL))
					.loaded("linkedFrom", { spans: [], truncated: false })
					.expect(text("Linked from"))
					.toBeAbsent()
				const failed = yield* pending()
				failed
					.loaded("detail", Option.some(DETAIL))
					.loadFailed("linkedFrom", FAILURE)
					.expect(text("Linked from"))
					.toBeAbsent()
					.expect(text("db.statement"))
					.toExist()
			}),
		))

	it("keeps the Linked from section when the span's own detail fails to load", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loadFailed("detail", FAILURE)
					.loaded("linkedFrom", { spans: [LINKING], truncated: false })
					.expect(text("Couldn't load all attributes. Showing the ones loaded with the trace."))
					.toExist()
					.expect(text("Linked from (1)"))
					.toExist()
					.click(
						role("button", {
							name: `Open linking span b7ad6b7169203331 in trace ${OTHER_TRACE}`,
						}),
					)
					.emitted(
						SpanPanelEvents.RequestedLinkedSpan({
							traceId: OTHER_TRACE,
							spanId: "b7ad6b7169203331",
						}),
					)
			}),
		))

	it("shows the instrumentation scope, the raw trace state and the sampling the span stands for", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded("detail", Option.some(FULL))
					.expect(text("Instrumentation scope"))
					.toExist()
					.expect(text("@opentelemetry/instrumentation-http"))
					.toExist()
					.expect(text("0.57.2"))
					.toExist()
					.expect(text("scope.kind"))
					.toExist()
					// An unset scope field is left out, not shown empty.
					.expect(text("Schema URL"))
					.toBeAbsent()
					.expect(text("ot=th:e666;rv:8c2a11f0b3d4e5"))
					.toExist()
					.expect(text("sampled 1 in 10"))
					.toExist()
			}),
		))

	it("a span with no links, scope, trace state or sampling shows none of those sections", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded(
					"detail",
					Option.some({
						...DETAIL,
						links: [],
						scope: { name: "", version: "", schemaUrl: "", attributes: {} },
						traceState: "",
						sampleRate: 1,
					}),
				)
					.expect(text("db.statement"))
					.toExist()
					.expect(text("Links ("))
					.toBeAbsent()
					.expect(text("Instrumentation scope"))
					.toBeAbsent()
					.expect(text("Trace state"))
					.toBeAbsent()
					.expect(text("sampled 1 in"))
					.toBeAbsent()
			}),
		))
})

describe("span panel truncation and flags", () => {
	it("says what the SDK dropped from a truncated span, and what its flags say", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded(
					"detail",
					Option.some({
						...DETAIL,
						flags: 0x301,
						droppedAttributesCount: 3,
						droppedEventsCount: 2,
						droppedLinksCount: 1,
					}),
				)
					.expect(text("truncated"))
					.toExist()
					.expect(text("Dropped by SDK"))
					.toExist()
					.expect(text("3 attributes, 2 events and 1 link"))
					.toExist()
					.expect(text("Flags"))
					.toExist()
					.expect(text("sampled"))
					.toExist()
					.expect(text("remote parent"))
					.toExist()
			}),
		))

	it("a span that dropped nothing shows its flags and no truncation", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded(
					"detail",
					Option.some({
						...DETAIL,
						flags: 0x100,
						droppedAttributesCount: 0,
						droppedEventsCount: 0,
						droppedLinksCount: 0,
					}),
				)
					.expect(text("not sampled"))
					.toExist()
					.expect(text("truncated"))
					.toBeAbsent()
					.expect(text("Dropped by SDK"))
					.toBeAbsent()
					.expect(text("0 attributes"))
					.toBeAbsent()
			}),
		))

	it("a row from before the columns draws neither: unknown is not 0 dropped", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending()
				s.loaded(
					"detail",
					Option.some({
						...DETAIL,
						flags: null,
						droppedAttributesCount: null,
						droppedEventsCount: null,
						droppedLinksCount: null,
					}),
				)
					.expect(text("db.statement"))
					.toExist()
					.expect(text("truncated"))
					.toBeAbsent()
					.expect(text("Dropped by SDK"))
					.toBeAbsent()
					.expect(text("Flags"))
					.toBeAbsent()
					.expect(text("sampled"))
					.toBeAbsent()
			}),
		))
})

describe("span reads", () => {
	const collect = <A>(stream: Stream.Stream<A>) => Effect.runPromise(Stream.runCollect(stream))

	it("a stale cached answer shows first and is revalidated; a fresh one is kept; none reads the source", async () => {
		const fetched = Stream.make("fetched")
		expect(
			Arr.fromIterable(
				await collect(
					cachedThenFetched(Effect.succeedSome({ data: "cached", isFresh: false }), fetched),
				),
			),
		).toEqual(["cached", "fetched"])
		expect(
			Arr.fromIterable(
				await collect(
					cachedThenFetched(Effect.succeedSome({ data: "cached", isFresh: true }), fetched),
				),
			),
		).toEqual(["cached"])
		expect(Arr.fromIterable(await collect(cachedThenFetched(Effect.succeedNone, fetched)))).toEqual([
			"fetched",
		])
	})
})

describe("span panel Effect UI spans", () => {
	it("a Command shows what issued it, where in the tree it ran and its args", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending({
					...PROPS,
					span: spanNode("cmd", 1, [], {
						spanName: "SaveOrder",
						spanKind: "Internal",
						spanAttributes: {
							"maple.effect_ui.command.mode": "switch",
							"maple.effect_ui.message": "ClickedSave",
							"maple.effect_ui.path": "/OrdersPage/OrderRow",
							"maple.effect_ui.arg.orderId": "ord_42",
						},
					}),
				})
				s.expect(text("Effect UI command"))
					.toExist()
					.expect(text("Issued by"))
					.toExist()
					.expect(text("OrderRow"))
					.toExist()
					.expect(text("Arg · orderId"))
					.toExist()
			}),
		))

	const message = (tag: string, offsetMs: number, source: string, sourceName: string) => ({
		name: tag,
		timestamp: FIXTURE_START,
		offsetMs,
		attributes: {
			"maple.effect_ui.event": "message",
			"maple.effect_ui.message": tag,
			"maple.effect_ui.source": source,
			"maple.effect_ui.source_name": sourceName,
			"maple.effect_ui.component": "OrderForm",
		},
	})
	const COMMAND = {
		"maple.effect_ui.command.mode": "switch",
		"maple.effect_ui.message": "ClickedSave",
		"maple.effect_ui.path": "/OrdersPage/OrderForm",
		"maple.effect_ui.source": "DomEvent",
		"maple.effect_ui.source_name": "click",
	}
	const commandPanel = (attrs: Record<string, string>) =>
		pending({
			...PROPS,
			span: spanNode("cmd", 1, [], {
				spanName: "SaveOrder",
				spanKind: "Internal",
				spanAttributes: { ...COMMAND, ...attrs },
			}),
		})
	const flow = role("group", { name: "How this Command came about" })

	it("a completed Command tells its story: the click, its result and the refetch it waited for", () =>
		expectSteps(
			Effect.gen(function* () {
				const attrs = {
					"maple.effect_ui.command.outcome": "Completed",
					"maple.effect_ui.command.result": "SavedOrder",
					"maple.effect_ui.command.wait": "settled",
				}
				const s = yield* commandPanel(attrs)
				s.expect(flow)
					.toHaveText(/click.*ClickedSave.*SaveOrder.*SavedOrder/)
					.expect(text("Waited for refetch"))
					.toExist()
					.expect(text("Settled"))
					.toExist()
					.expect(text("Superseded by a newer run"))
					.toBeAbsent()
					.loaded(
						"detail",
						Option.some({
							spanAttributes: { ...COMMAND, ...attrs },
							resourceAttributes: {},
							events: [
								message("SavedOrder", 47, "Command", "SaveOrder"),
								message("ValidatedOrder", 4, "Command", "SaveOrder"),
								{
									name: "cache.flush",
									timestamp: FIXTURE_START,
									offsetMs: 9,
									attributes: {},
								},
							],
						}),
					)
					.expect(text("Sent by this Command"))
					.toExist()
					.expect(text("ValidatedOrder"))
					.toExist()
					.expect(text("result"))
					.toExist()
					// The two messages moved to the story; the Events list keeps the other one.
					.expect(text("cache.flush"))
					.toExist()
					.expect(role("listitem"))
					.toHaveCount(3)
			}),
		))

	it("a superseded Command and one whose refetch never came say so in the block's badge", () =>
		expectSteps(
			Effect.gen(function* () {
				const superseded = yield* commandPanel({
					"maple.effect_ui.command.outcome": "Interrupted",
					"maple.effect_ui.command.interrupt_reason": "switch",
				})
				superseded
					.expect(text("Superseded by a newer run"))
					.toExist()
					.expect(flow)
					.toHaveText(/SaveOrder.*superseded/)
				const unmounted = yield* commandPanel({
					"maple.effect_ui.command.outcome": "Interrupted",
					"maple.effect_ui.command.interrupt_reason": "unmount",
				})
				unmounted.expect(text("Stopped: component unmounted")).toExist()
				const gaveUp = yield* commandPanel({
					"maple.effect_ui.command.outcome": "Completed",
					"maple.effect_ui.command.wait": "budget",
					"maple.effect_ui.command.outstanding": '["orders","order-totals"]',
				})
				gaveUp
					.expect(text("Gave up waiting for refetch"))
					.toExist()
					.expect(text("orders, order-totals"))
					.toExist()
			}),
		))

	it("a navigation lists the messages no Command sent, each with its source and component", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* pending({
					...PROPS,
					span: spanNode("nav", 0, [], {
						spanName: "pageload OrderDetail",
						spanKind: "Internal",
						spanAttributes: { "url.path": "/orders/1" },
					}),
				})
				s.loaded(
					"detail",
					Option.some({
						spanAttributes: { "url.path": "/orders/1" },
						resourceAttributes: {},
						events: [
							message("ClickedSave", 12, "DomEvent", "click"),
							message("GotOrders", 5, "Query", "orders"),
						],
					}),
				)
					.expect(text("Messages (2)"))
					.toExist()
					.expect(text("Sent outside a Command"))
					.toExist()
					.expect(text("orders · OrderForm"))
					.toExist()
					.expect(Locator.attr("aria-label", "DOM event · click"))
					.toExist()
					.expect(text("Events ("))
					.toBeAbsent()
			}),
		))
})
