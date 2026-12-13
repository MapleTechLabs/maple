// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The trace page's behaviour, ported from the Foldkit page's scene tests: the reads a trace asks
// for, the selection and the view written to the URL, Escape and the mobile span sheet. What
// Foldkit tested of its own request bookkeeping (superseded keys) is the query cache's now.
import { Component } from "effect/ui"
import { Story } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { shortId } from "@maple/ui/lib/ids"
import { Array as Arr, Effect, Option, Schema, type Scope, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { assert, describe, it } from "vitest"
import { Navigate, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA } from "../../context"
import {
	FIXTURE_DB,
	FIXTURE_TRACE,
	FIXTURE_TRACE_DATA,
	traceFixtureLayer,
	traceFixtureProps,
} from "./fixtures"
import { snappedCorrelationWindow } from "./trace-route"
import { ReadListQuery, TracePageMessage, TracePageNoDeps, traceBreadcrumbs } from "./TracePage"
import { TraceViewComponent, TraceViewEvents, TraceViewMessage, type TraceViewProps } from "./TraceView"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

type Steps = Story.Steps<typeof TraceViewComponent>

const PROPS: TraceViewProps = {
	traceId: FIXTURE_TRACE,
	t: "2026-10-01 11:43:32",
	view: "timeline",
	isPeek: false,
	dialogId: "trace-page",
	listQuery: "",
	orgId: "org_parity",
	timeZone: "UTC",
	isMobile: false,
}

const QueryArgs = Schema.UndefinedOr(Schema.Record(Schema.String, Schema.Unknown))

const argsOf = (s: Steps, name: string) =>
	Schema.decodeUnknownSync(QueryArgs)(
		Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args,
	)

/** The trace entered; its clock and replay stay out. */
const entered = (props: Partial<TraceViewProps> = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(TraceViewComponent, { ...PROPS, ...props })
		s.keepPending("clock").keepPending("replay")
		return s
	})

/** The hierarchy answered: the correlation reads start under its window. */
const loaded = (s: Steps) =>
	s
		.keepPending("hierarchy")
		.loaded("hierarchy", FIXTURE_TRACE_DATA)
		.keepPending("logsCount")
		.keepPending("productEvents")
		.keepPending("spanEvents")

describe("trace", () => {
	it("entry asks for the span hierarchy at the URL's time and the replays together", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				s.keepPending("hierarchy")
				assert.deepStrictEqual(argsOf(s, "hierarchy"), {
					orgId: "org_parity",
					traceId: FIXTURE_TRACE,
					timestamp: "2026-10-01 11:43:32",
				})
				assert.deepStrictEqual(argsOf(s, "replay"), { orgId: "org_parity", traceId: FIXTURE_TRACE })
				assert.isUndefined(argsOf(s, "logsCount"))
			}),
		))

	it("an id that is not a trace id asks for nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(TraceViewComponent, { ...PROPS, traceId: "  " })
				s.keepPending("clock")
				assert.isUndefined(argsOf(s, "hierarchy"))
				assert.isUndefined(argsOf(s, "replay"))
			}),
		))

	it("a loaded trace asks for its span events, its logs count and product events in its window", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				loaded(s)
				assert.deepInclude(argsOf(s, "spanEvents"), { traceId: FIXTURE_TRACE, totalDurationMs: 120 })
				const window = Option.getOrThrow(snappedCorrelationWindow("2026-10-01 11:43:32.411", 120))
				assert.deepStrictEqual(argsOf(s, "logsCount"), {
					orgId: "org_parity",
					traceId: FIXTURE_TRACE,
					...window,
				})
				// Five minutes either side of the trace, snapped.
				assert.strictEqual(Str.slice(0, 16)(window.startTime), "2026-10-01 11:38")
				assert.deepStrictEqual(argsOf(s, "productEvents"), argsOf(s, "logsCount"))
			}),
		))

	it("inside the peek no span or product events are read", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ isPeek: true })
				s.keepPending("hierarchy").loaded("hierarchy", FIXTURE_TRACE_DATA).keepPending("logsCount")
				assert.isUndefined(argsOf(s, "spanEvents"))
				assert.isUndefined(argsOf(s, "productEvents"))
			}),
		))

	it("View span on the error callout asks for the failing span; re-picking the selected span asks nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				loaded(s)
				s.send(TraceViewMessage.PickedSpan({ spanId: FIXTURE_DB.spanId })).emitted(
					TraceViewEvents.SelectedSpan({ spanId: FIXTURE_DB.spanId }),
				)
				s.props((props) => ({ ...props, spanId: FIXTURE_DB.spanId }))
				s.send(TraceViewMessage.PickedSpan({ spanId: FIXTURE_DB.spanId })).expectNone()
				assert.lengthOf(s.current.emitted, 0)
			}),
		))

	it("Escape on the page closes the span panel; there is no Escape listener without a span", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId })
				loaded(s)
				assert.include(s.subscriptions, "trace-escape-closes-span:true")
				s.subscription(
					"trace-escape-closes-span:true",
					TraceViewMessage.PickedSpan({ spanId: null }),
				).emitted(TraceViewEvents.SelectedSpan({ spanId: null }))
				s.props((props) => ({ ...props, spanId: undefined }))
				assert.notInclude(s.subscriptions, "trace-escape-closes-span:true")
			}),
		))

	it("a tab click asks for its view; the selected tab asks nothing", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered()
				loaded(s)
				s.send(TraceViewMessage.SelectedTab({ value: "waterfall" })).emitted(
					TraceViewEvents.ChangedView({ view: "waterfall" }),
				)
				s.send(TraceViewMessage.SelectedTab({ value: "timeline" }))
				assert.lengthOf(s.current.emitted, 0)
			}),
		))

	it("a span panel filter goes to a fresh traces list carrying only that attribute", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedAttributeFilter({
						scope: "resource",
						key: "service.namespace",
						value: "shop",
						isExclude: true,
					}),
				)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key),
				)?.command.args
				s.resolve(Navigate, Component.noop)
				const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
				const params = new URL(url, "https://app.test").searchParams
				assert.strictEqual(new URL(url, "https://app.test").pathname, "/traces")
				assert.deepStrictEqual(JSON.parse(params.get("resourceAttributeFilters") ?? "null"), [
					{ key: "service.namespace", value: "shop", negated: true },
				])
			}),
		))

	it("a span link inside this trace selects its span; one to another trace opens it at that span", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId, view: "waterfall" })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedLinkedSpan({
						traceId: FIXTURE_TRACE,
						spanId: "1a2b3c4d5e6f7081",
					}),
				).emitted(TraceViewEvents.SelectedSpan({ spanId: "1a2b3c4d5e6f7081" }))
				const other = "4bf92f3577b34da6a3ce929d0e0e4736"
				s.send(TraceViewMessage.RequestedLinkedSpan({ traceId: other, spanId: "00f067aa0ba902b7" }))
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key),
				)?.command.args
				s.resolve(Navigate, Component.noop)
				const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
				const parsed = new URL(url, "https://app.test")
				assert.strictEqual(parsed.pathname, `/traces/${other}`)
				assert.strictEqual(parsed.searchParams.get("spanId"), "00f067aa0ba902b7")
				assert.strictEqual(parsed.searchParams.get("view"), "waterfall")
			}),
		))

	it("a link to this trace selects its span when the route's id carries whitespace", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ traceId: ` ${FIXTURE_TRACE} `, view: "waterfall" })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedLinkedSpan({
						traceId: FIXTURE_TRACE,
						spanId: FIXTURE_DB.spanId,
					}),
				).emitted(TraceViewEvents.SelectedSpan({ spanId: FIXTURE_DB.spanId }))
				assert.isFalse(Arr.some(s.pending, (run) => run.command.name === Navigate.key))
			}),
		))

	it("a link to a span of this trace that is not loaded keeps the selection and says so", () =>
		story(
			Effect.gen(function* () {
				const s = yield* entered({ spanId: FIXTURE_DB.spanId, view: "waterfall" })
				loaded(s)
				s.send(
					TraceViewMessage.RequestedLinkedSpan({
						traceId: FIXTURE_TRACE,
						spanId: "ffffffffffffffff",
					}),
				)
				assert.lengthOf(s.current.emitted, 0)
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === ShowToast.key),
				)?.command.args
				s.resolve(ShowToast, Component.noop)
				assert.include(JSON.stringify(args), "That span is not loaded")
			}),
		))
})

describe("trace page", () => {
	it("a picked span is written to the URL in place, keeping the list filters riding on it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(TracePageNoDeps, traceFixtureProps({ view: "flow" }))
				s.keepPending("hierarchy")
				s.resolve(
					ReadListQuery,
					TracePageMessage.CompletedReadListQuery({ listQuery: "services=%5B%22checkout%22%5D" }),
				)
				s.send(TracePageMessage.SelectedSpan({ spanId: FIXTURE_DB.spanId }))
				const args = Option.getOrUndefined(
					Arr.findFirst(s.pending, (run) => run.command.name === Navigate.key),
				)?.command.args
				s.resolve(Navigate, Component.noop)
				const url = typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
				const isReplace =
					typeof args === "object" && args !== null && "isReplace" in args && args.isReplace
				const parsed = new URL(url, "https://app.test")
				assert.strictEqual(parsed.pathname, `/traces/${FIXTURE_TRACE}`)
				assert.strictEqual(parsed.searchParams.get("spanId"), FIXTURE_DB.spanId)
				assert.strictEqual(parsed.searchParams.get("view"), "flow")
				assert.strictEqual(parsed.searchParams.get("services"), '["checkout"]')
				assert.isTrue(isReplace)
			}),
		))

	it("the Traces crumb keeps the list filters; the trace crumb follows the read", () => {
		const loading = traceBreadcrumbs(FIXTURE_TRACE, "hasError=true", AsyncResult.initial())
		assert.deepStrictEqual(loading, [
			{ label: "Traces", href: "/traces?hasError=true" },
			{ label: "Loading…" },
		])
		assert.deepStrictEqual(traceBreadcrumbs("  ", "", AsyncResult.initial())[1], { label: "Not found" })
		assert.deepStrictEqual(
			traceBreadcrumbs(FIXTURE_TRACE, "", AsyncResult.success(FIXTURE_TRACE_DATA))[1],
			{
				label: shortId(FIXTURE_TRACE, "trace"),
			},
		)
	})

	it("a trace cut at the span cap says how many of its spans it shows, a whole one nothing", async () => {
		const cut = (totalSpanCount: number | undefined) =>
			componentHtml(
				TracePageNoDeps,
				traceFixtureProps(),
				traceFixtureLayer({
					hierarchy: { ok: { ...FIXTURE_TRACE_DATA, truncated: true, totalSpanCount } },
				}),
			)
		const [whole, counted, uncounted] = await Promise.all([
			componentHtml(TracePageNoDeps, traceFixtureProps(), traceFixtureLayer()),
			cut(12_431),
			cut(undefined),
		])
		assert.notInclude(whole, "Showing")
		assert.include(counted, "Showing 4 of 12,431 spans")
		assert.include(uncounted, "Showing 4 spans of a larger trace")
	})

	it("a URL naming a span the trace did not load says so, cut at the cap or not", async () => {
		const at = (spanId: string | undefined, truncated: boolean) =>
			componentHtml(
				TracePageNoDeps,
				traceFixtureProps(spanId === undefined ? {} : { spanId }),
				traceFixtureLayer({ hierarchy: { ok: { ...FIXTURE_TRACE_DATA, truncated } } }),
			)
		const [none, loadedSpan, cut, absent] = await Promise.all([
			at(undefined, true),
			at(FIXTURE_DB.spanId, true),
			at("ffffffffffffffff", true),
			at("ffffffffffffffff", false),
		])
		assert.notInclude(none, "The linked span is not shown")
		assert.notInclude(loadedSpan, "The linked span is not shown")
		assert.include(cut, "It is not among the spans this view loaded for the trace.")
		assert.include(absent, "It is not among the spans this view loaded for the trace.")
	})

	it("below md the selected span opens in a bottom sheet instead of the split", async () => {
		const search = { spanId: FIXTURE_DB.spanId }
		const phone = { ...DESKTOP_MEDIA, isMobile: true, isBelowSm: true, isBelowLg: true }
		const [desktop, mobile] = await Promise.all([
			componentHtml(TracePageNoDeps, traceFixtureProps(search), traceFixtureLayer()),
			componentHtml(
				TracePageNoDeps,
				traceFixtureProps(search, FIXTURE_TRACE, phone),
				traceFixtureLayer(),
			),
		])
		assert.include(desktop, 'data-slot="resizable-handle"')
		assert.notInclude(mobile, 'data-slot="resizable-handle"')
		assert.include(mobile, "Span details")
		assert.include(mobile, 'data-slot="sheet-popup"')
	})
})
