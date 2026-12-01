// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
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
		s.keepPending("detail").keepPending("logs").keepPending("profile"),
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
