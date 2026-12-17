// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The rail's severity floor: a row action in the severity section, written to the host's query.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ReadRememberedFilterSections } from "../../kit/filters/FilterSections"
import { FIXTURE_FACETS, FIXTURE_WINDOW } from "../fixtures"
import type { LogFacets } from "../log-source"
import { LogsRail, LogsRailEvents, LogsRailMessage } from "./LogsRail"
import type { LogsQuery } from "./query"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator

const propsOf = (query: LogsQuery, pinnedNamespace: string | null = null) => ({
	scope: "org_parity",
	query,
	window: FIXTURE_WINDOW,
	pinnedNamespace,
	timeZone: "UTC",
	mainFailure: null,
})

const mounted = (
	query: LogsQuery,
	facets: LogFacets = FIXTURE_FACETS,
	pinnedNamespace: string | null = null,
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LogsRail, propsOf(query, pinnedNamespace))
		s.resolve(
			ReadRememberedFilterSections,
			LogsRailMessage.CompletedReadRememberedSections({ remembered: {} }),
		)
		s.loaded("facets", facets)
		return s
	})

const pressed = (level: string) => role("button", { name: `${level} and above` })
const belowFloor = Locator.attr("data-below-threshold", "")
const labelsOf = (boxes: ReadonlyArray<Locator.Node>) => Arr.map(boxes, (box) => box.attrs?.["aria-label"])

describe("logs rail minimum severity", () => {
	it("is a row action in the severity section, not a section of its own", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* mounted({ services: ["api"] })
					expect(s.query(Locator.text("Minimum severity"))).toBeUndefined()
					// Most severe first, so "and above" reads up the list.
					expect(labelsOf(s.all(role("checkbox"))).slice(0, 4)).toEqual([
						"ERROR",
						"WARN",
						"INFO",
						"DEBUG",
					])
					s.expect(pressed("WARN")).toHaveAttribute("aria-pressed", "false")
					expect(s.all(belowFloor)).toHaveLength(0)
					s.click(pressed("WARN")).emitted(
						LogsRailEvents.ChangedQuery({ query: { services: ["api"], minSeverity: 13 } }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("marks the URL's floor on its row, fades the levels under it, and lifts it on a second press", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* mounted({ minSeverity: 13 })
					s.expect(pressed("WARN")).toHaveAttribute("aria-pressed", "true")
					s.expect(pressed("ERROR")).toHaveAttribute("aria-pressed", "false")
					s.expect(Locator.text("and above")).toExist()
					expect(
						Arr.map(s.all(belowFloor), (row) => /^[A-Z]+/u.exec(Locator.textOf(row))?.[0]),
					).toEqual(["INFO", "DEBUG"])
					s.expect(Locator.text("Clear all")).toExist()
					s.click(pressed("WARN")).emitted(
						LogsRailEvents.ChangedQuery({ query: { minSeverity: undefined } }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("keeps a row for the floor's level when no log in the window has it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* mounted({ minSeverity: 21 })
					expect(labelsOf(s.all(role("checkbox")))[0]).toBe("FATAL")
					s.expect(pressed("FATAL")).toHaveAttribute("aria-pressed", "true")
					expect(s.all(belowFloor)).toHaveLength(4)
				}),
			),
		).resolves.toBeUndefined())

	it("fades no level a floor between two levels still lets through", () =>
		expect(
			run(
				Effect.gen(function* () {
					// 15 is inside WARN (13 to 16): WARN logs can pass, INFO and DEBUG cannot.
					const s = yield* mounted({ minSeverity: 15 })
					expect(s.all(belowFloor)).toHaveLength(2)
					s.expect(pressed("WARN")).toHaveAttribute("aria-pressed", "false")
				}),
			),
		).resolves.toBeUndefined())
})

describe("logs rail events", () => {
	const eventBox = (name: string) => role("checkbox", { name })
	// The single checkbox is named by its label element, which the role locator does not follow.
	const eventsOnly = Locator.attr("aria-labelledby", "filter-Events-only-label")

	it("lists the window's event names with their counts; a pick filters on that name", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* mounted({ services: ["api"] })
					s.expect(eventBox("checkout.order.placed")).toExist()
					s.expect(Locator.text("96")).toExist()
					s.click(eventBox("checkout.order.placed")).emitted(
						LogsRailEvents.ChangedQuery({
							query: { services: ["api"], eventNames: ["checkout.order.placed"] },
						}),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a second pick adds a name, and unticking the last one clears the filter", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* mounted({ eventNames: ["checkout.order.placed"] })
					s.click(eventBox("cart.item.added")).emitted(
						LogsRailEvents.ChangedQuery({
							query: { eventNames: ["checkout.order.placed", "cart.item.added"] },
						}),
					)
					s.click(eventBox("checkout.order.placed")).emitted(
						LogsRailEvents.ChangedQuery({ query: { eventNames: undefined } }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("Events only is the events view: it asks for every record with an event name, and lifts on a second press", () =>
		expect(
			run(
				Effect.gen(function* () {
					const off = yield* mounted({})
					off.expect(eventsOnly).toHaveAttribute("aria-checked", "false")
					// The id it is labelled by exists and holds no space, so the checkbox has its name.
					off.expect(Locator.attr("id", "filter-Events-only-label")).toHaveText("Events only")
					off.click(eventsOnly).emitted(
						LogsRailEvents.ChangedQuery({ query: { eventsOnly: true } }),
					)
					const on = yield* mounted({ eventsOnly: true })
					on.expect(eventsOnly).toHaveAttribute("aria-checked", "true")
					on.click(eventsOnly).emitted(
						LogsRailEvents.ChangedQuery({ query: { eventsOnly: undefined } }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("hides the counts under a namespace pin or an attribute filter, which the rollup cannot follow", () =>
		expect(
			run(
				Effect.gen(function* () {
					const pinned = yield* mounted({}, FIXTURE_FACETS, "shop")
					pinned.expect(eventBox("checkout.order.placed")).toExist()
					pinned.expect(Locator.text("96")).toBeAbsent()
					const filtered = yield* mounted({ attrs: ["log:http.route=/pay"] })
					filtered.expect(eventBox("checkout.order.placed")).toExist()
					filtered.expect(Locator.text("96")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("has no Event section for an org that sends no events, and keeps it while a filter is set", () =>
		expect(
			run(
				Effect.gen(function* () {
					const none: LogFacets = { ...FIXTURE_FACETS, eventNames: [] }
					const plain = yield* mounted({}, none)
					plain.expect(Locator.text("Events only")).toBeAbsent()
					expect(plain.query(Locator.text("Event"))).toBeUndefined()
					// A linked filter on a name the window no longer holds can still be lifted.
					const linked = yield* mounted({ eventNames: ["old.event"] }, none)
					linked.expect(eventBox("old.event")).toExist()
					linked.expect(Locator.text("Events only")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
