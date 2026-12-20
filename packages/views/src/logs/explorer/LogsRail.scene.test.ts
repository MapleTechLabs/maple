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

describe("logs rail minimum severity", () => {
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
})

describe("logs rail events", () => {
	const eventBox = (name: string) => role("checkbox", { name })

	it("hides the counts under a namespace pin or an attribute filter, which the rollup cannot follow", async () => {
		await expect(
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
		).resolves.toBeUndefined()

		// has no Event section for an org that sends no events, and keeps it while a filter is set
		await expect(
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
		).resolves.toBeUndefined()
	})
})
