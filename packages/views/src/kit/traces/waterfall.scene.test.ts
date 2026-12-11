// @effect-diagnostics experimentalApiUsage:off
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, it } from "vitest"
import { SMALL_TRACE, spanIdOf, spanNode, traceOf } from "../../fixtures/trace-fixture"
import type { TraceData } from "../../traces/trace-data"
import { Waterfall, WaterfallEvents, WaterfallMessage, type WaterfallProps } from "./Waterfall"
import { VirtualizeWaterfall } from "./VirtualizeWaterfall"

/** Runs a scene in its own scope; its steps throw on a failed check, so a resolved run is a passed one. */
const expectSteps = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator
const text = Locator.text
const rows = Locator.attr("data-index")

const propsOf = (trace: TraceData, selectedSpanId: string | null = null): WaterfallProps => ({
	rootSpans: trace.rootSpans,
	totalDurationMs: trace.totalDurationMs,
	traceStartTime: trace.traceStartTime ?? "",
	selectedSpanId,
})

const windowOver = (count: number) => ({
	rows: Arr.map(Arr.range(0, count - 1), (index) => ({ index, start: index * 33 })),
	totalSize: count * 33,
})

/** A waterfall mounted with its virtualizer acknowledged and showing the first `count` rows. */
const waterfallAt = (props: WaterfallProps, count: number) =>
	Effect.map(HtmlScene.make(Waterfall, props), (s) =>
		s.expectMount(VirtualizeWaterfall()).mounted(VirtualizeWaterfall, windowOver(count)),
	)

describe("waterfall", () => {
	it("draws nothing until the virtualizer reports, then the rows of its window at their offsets", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(Waterfall, propsOf(SMALL_TRACE))
				s.expectMount(VirtualizeWaterfall())
					.expect(rows)
					.toHaveCount(0)
					.mounted(VirtualizeWaterfall, windowOver(4))
					.expect(rows)
					.toHaveCount(4)
					.expect(Locator.attr("data-index", "2"))
					.toHaveAttribute("style", /translateY\(66px\)/)
					.expect(text("span c"))
					.toExist()
			}),
		))

	it("a short trace opens every parent; a long one folds deep levels but keeps errors open", () =>
		expectSteps(
			Effect.gen(function* () {
				const deep = spanNode("d0", 3, [spanNode("d1", 4, [spanNode("d2", 5)])])
				const failing = spanNode("e0", 3, [spanNode("e1", 4, [], { statusCode: "Error" })])
				const filler = Arr.map(Arr.range(0, 23), (i) => spanNode(`f${i}`, 1))
				const long = traceOf([
					spanNode("r", 0, [spanNode("a", 1, [spanNode("b", 2, [deep, failing])]), ...filler]),
				])
				const s = yield* waterfallAt(propsOf(long), 40)
				s.expect(text("span d0"))
					.toExist()
					.expect(text("span d1"))
					.toBeAbsent()
					.expect(text("span e1"))
					.toExist()
			}),
		))

	it("collapsing hides rows and the header counts what is hidden", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(propsOf(SMALL_TRACE), 4)
				s.expect(text(" of "))
					.toBeAbsent()
					.click(role("button", { name: "Collapse all" }))
					.expect(text("span c"))
					.toBeAbsent()
					.expect(text("span a"))
					.toBeAbsent()
					.expect(text("span r"))
					.toExist()
					.expect(Locator.text("1 of 4 spans"))
					.toExist()
			}),
		))

	it("a parent's chevron folds its children without selecting it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(propsOf(SMALL_TRACE), 4)
				const rootToggle = (name: string) =>
					Locator.inside(Locator.attr("data-index", "0"), role("button", { name }))
				s.click(rootToggle("Collapse span"))
					.expect(text("span a"))
					.toBeAbsent()
					.expect(text("+3"))
					.toExist()
					.click(rootToggle("Expand span"))
					.expect(text("span a"))
					.toExist()
			}),
		))

	it("depth controls step one level and go all the way", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(propsOf(SMALL_TRACE), 4)
				s.click(role("button", { name: "Collapse one level" }))
					.expect(text("span c"))
					.toBeAbsent()
					.expect(text("span b"))
					.toExist()
					.click(role("button", { name: "Expand one level" }))
					.expect(text("span c"))
					.toExist()
					.click(role("button", { name: "Collapse all" }))
					.expect(text("span a"))
					.toBeAbsent()
					.click(role("button", { name: "Expand all" }))
					.expect(text("span c"))
					.toExist()
			}),
		))

	it("clicking a row asks the page to select it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(propsOf(SMALL_TRACE), 4)
				s.click(role("button", { name: "span b" })).emitted(
					WaterfallEvents.SelectedSpan({ spanId: spanIdOf("b") }),
				)
			}),
		))

	it("rows mark what each span called and what runs the service it enters", () =>
		expectSteps(
			Effect.gen(function* () {
				const api = { "telemetry.sdk.name": "effect", "process.runtime.name": "bun" }
				const trace = traceOf([
					spanNode(
						"r",
						0,
						[
							spanNode("q", 1, [], {
								spanAttributes: { "db.system.name": "postgresql" },
								resourceAttributes: api,
							}),
							spanNode("l", 1, [], {
								serviceName: "agent",
								spanAttributes: { "gen_ai.provider.name": "anthropic" },
								resourceAttributes: { "telemetry.sdk.language": "python" },
							}),
							spanNode("w", 1, [], {
								serviceName: "edge",
								resourceAttributes: {
									"cloud.platform": "cloudflare.workers",
									"process.runtime.name": "workerd",
								},
							}),
						],
						{ resourceAttributes: api },
					),
				])
				const s = yield* waterfallAt(propsOf(trace), 4)
				s.expect(role("img", { name: "PostgreSQL" }))
					.toExist()
					.expect(role("img", { name: "Cloudflare Worker" }))
					.toExist()
					.expect(role("img", { name: "LLM call · Anthropic" }))
					.toExist()
					.expect(role("img", { name: "Python" }))
					.toExist()
					// The query stays in the root's service, so only the root carries its runtime.
					.expect(role("img", { name: "Effect on Bun" }))
					.toHaveCount(1)
			}),
		))

	it("a selection made after mount reveals its ancestors without undoing user toggles", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(propsOf(SMALL_TRACE), 4)
				s.click(role("button", { name: "Collapse all" }))
					.expect(text("span c"))
					.toBeAbsent()
					.props(propsOf(SMALL_TRACE, spanIdOf("c")))
					.subscription(
						`WaterfallSelection:${JSON.stringify(spanIdOf("c"))}`,
						WaterfallMessage.ChangedSelection({ spanId: spanIdOf("c") }),
					)
					.expect(text("span c"))
					.toExist()
					.expect(Locator.attr("data-waterfall-selected", spanIdOf("c")))
					.toExist()
			}),
		))
})

describe("waterfall span search", () => {
	// r → a → b → c, where only `c` carries the attribute searched for.
	const tagged = traceOf(
		[
			spanNode("r", 0, [
				spanNode("a", 1, [
					spanNode("b", 2, [
						spanNode("c", 3, [], { spanAttributes: { "db.system.name": "postgresql" } }),
					]),
				]),
			]),
		],
		10,
	)
	const searchable = (trace: TraceData) => ({ ...propsOf(trace), hasSearch: true })
	const row = (id: string) => Locator.inside(rows, role("button", { name: `span ${id}` }))

	it("shows no search box unless the page asks for one", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(propsOf(SMALL_TRACE), 4)
				s.expect(role("textbox")).toBeAbsent()
				const withSearch = yield* waterfallAt(searchable(SMALL_TRACE), 4)
				withSearch.expect(role("textbox", { name: "Search spans" })).toExist()
			}),
		))

	it("dims the misses, rings the matches and counts them over the whole trace", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(searchable(SMALL_TRACE), 4)
				s.type(role("textbox"), "span b")
					.expect(text("1 of 4"))
					.toExist()
					.expect(Locator.attr("class", /ring-primary-a4/))
					.toHaveCount(1)
					.expect(Locator.attr("class", /opacity-40/))
					.toHaveCount(3)
					.click(role("button", { name: "Clear search" }))
					.expect(Locator.attr("class", /opacity-40/))
					.toHaveCount(0)
					.expect(row("b"))
					.toExist()
			}),
		))

	it("Enter steps to a match on an attribute, opening its folded parents and scrolling to it", () =>
		expectSteps(
			Effect.gen(function* () {
				const s = yield* waterfallAt(searchable(tagged), 4)
				s.click(role("button", { name: "Collapse all" }))
					.expect(text("span c"))
					.toBeAbsent()
					.type(role("textbox"), "postgresql")
					.expect(text("1 of 4"))
					.toHaveCount(2)
					.keydown(role("textbox"), "Enter")
					.expect(text("1/1"))
					.toExist()
					.expect(text("span c"))
					.toExist()
					.expect(Locator.attr("data-waterfall-focus", `${spanIdOf("c")} 1`))
					.toExist()
					.expect(Locator.attr("class", /ring-primary\/60/))
					.toHaveCount(1)
					// The only match again: the step counts on, so the scroller goes back to it.
					.keydown(role("textbox"), "Enter")
					.expect(Locator.attr("data-waterfall-focus", `${spanIdOf("c")} 2`))
					.toExist()
					// Escape clears the search and leaves the rows it opened.
					.keydown(role("textbox"), "Escape")
					.expect(role("button", { name: "Clear search" }))
					.toBeAbsent()
					.expect(Locator.attr("data-waterfall-focus", ""))
					.toExist()
					.expect(text("span c"))
					.toExist()
			}),
		))
})

describe("waterfall Effect UI spans", () => {
	it("a navigation reads as its route, and a Command as the message that issued it", () =>
		expectSteps(
			Effect.gen(function* () {
				const trace = traceOf([
					spanNode(
						"nav",
						0,
						[
							spanNode("cmd", 1, [], {
								spanName: "SaveOrder",
								spanKind: "Internal",
								spanAttributes: {
									"maple.effect_ui.command.mode": "switch",
									"maple.effect_ui.message": "ClickedSave",
									"maple.effect_ui.path": "/OrdersPage/OrderRow",
								},
							}),
						],
						{
							spanName: "pageload OrderDetail",
							spanKind: "Internal",
							spanAttributes: { "url.path": "/orders/1" },
						},
					),
				])
				const s = yield* waterfallAt(propsOf(trace), 2)
				s.expect(text("OrderDetail"))
					.toExist()
					.expect(text("ClickedSave → "))
					.toExist()
					.expect(Locator.attr("aria-label", "Effect UI command · from ClickedSave"))
					.toExist()
					.expect(Locator.attr("aria-label", "Page load · /orders/1"))
					.toExist()
			}),
		))

	it("a Command row leads with the DOM event and ends with its result", () =>
		expectSteps(
			Effect.gen(function* () {
				const trace = traceOf([
					spanNode("cmd", 0, [], {
						spanName: "SaveOrder",
						spanKind: "Internal",
						spanAttributes: {
							"maple.effect_ui.command.mode": "switch",
							"maple.effect_ui.message": "ClickedSave",
							"maple.effect_ui.source": "DomEvent",
							"maple.effect_ui.source_name": "click",
							"maple.effect_ui.command.outcome": "Completed",
							"maple.effect_ui.command.result": "SavedOrder",
						},
					}),
				])
				const s = yield* waterfallAt(propsOf(trace), 1)
				s.expect(text("click · "))
					.toExist()
					.expect(text(" → SavedOrder"))
					.toExist()
					.expect(text("superseded"))
					.toBeAbsent()
					.expect(Locator.attr("title", "click → ClickedSave → SaveOrder → SavedOrder"))
					.toExist()
			}),
		))

	it("a superseded run stays in the list, marked, without a result; a failed one says failed", () =>
		expectSteps(
			Effect.gen(function* () {
				const run = (id: string, attrs: Record<string, string>) =>
					spanNode(id, 0, [], {
						spanName: "SearchCustomers",
						spanKind: "Internal",
						spanAttributes: {
							"maple.effect_ui.command.mode": "switch",
							"maple.effect_ui.message": "ChangedSearch",
							"maple.effect_ui.command.result": "LoadedCustomers",
							...attrs,
						},
					})
				const trace = traceOf([
					run("old", {
						"maple.effect_ui.command.outcome": "Interrupted",
						"maple.effect_ui.command.interrupt_reason": "switch",
					}),
					run("bad", { "maple.effect_ui.command.outcome": "Failed" }),
				])
				const s = yield* waterfallAt(propsOf(trace), 2)
				s.expect(text("SearchCustomers"))
					.toHaveCount(2)
					.expect(text("superseded"))
					.toExist()
					.expect(Locator.attr("title", "Superseded by a newer run"))
					.toExist()
					.expect(text("failed"))
					.toExist()
					.expect(text(" → LoadedCustomers"))
					.toBeAbsent()
			}),
		))

	it("a Command another Command or a mount started leads with its source, without repeating init", () =>
		expectSteps(
			Effect.gen(function* () {
				const command = (id: string, name: string, attrs: Record<string, string>) =>
					spanNode(id, 0, [], {
						spanName: name,
						spanKind: "Internal",
						spanAttributes: { "maple.effect_ui.command.mode": "concurrent", ...attrs },
					})
				const trace = traceOf([
					command("chain", "RefreshTotals", {
						"maple.effect_ui.message": "SavedOrder",
						"maple.effect_ui.source": "Command",
						"maple.effect_ui.source_name": "SaveOrder",
					}),
					command("init", "PollStock", {
						"maple.effect_ui.message": "init",
						"maple.effect_ui.source": "Mount",
					}),
				])
				const s = yield* waterfallAt(propsOf(trace), 2)
				s.expect(text("SaveOrder · "))
					.toExist()
					.expect(text("init → "))
					.toExist()
					.expect(text("mount · "))
					.toBeAbsent()
			}),
		))
})
