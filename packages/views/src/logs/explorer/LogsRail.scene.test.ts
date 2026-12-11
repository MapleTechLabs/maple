// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The rail's minimum severity chips: one pick at a time, written to the host's query.
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { ReadRememberedFilterSections } from "../../kit/filters/FilterSections"
import { FIXTURE_FACETS, FIXTURE_WINDOW } from "../fixtures"
import { LogsRail, LogsRailEvents, LogsRailMessage } from "./LogsRail"
import type { LogsQuery } from "./query"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const { role } = HtmlLocator

const propsOf = (query: LogsQuery) => ({
	scope: "org_parity",
	query,
	window: FIXTURE_WINDOW,
	pinnedNamespace: null,
	timeZone: "UTC",
	mainFailure: null,
})

const mounted = (query: LogsQuery) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(LogsRail, propsOf(query))
		s.resolve(
			ReadRememberedFilterSections,
			LogsRailMessage.CompletedReadRememberedSections({ remembered: {} }),
		)
		s.loaded("facets", FIXTURE_FACETS)
		return s
	})

describe("logs rail minimum severity", () => {
	it("a chip sets the floor to its level's first severity number, beside the other filters", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* mounted({ services: ["api"] })
					s.expect(role("button", { name: "WARN and above" })).toHaveAttribute(
						"aria-pressed",
						"false",
					)
					s.click(role("button", { name: "WARN and above" })).emitted(
						LogsRailEvents.ChangedQuery({ query: { services: ["api"], minSeverity: 13 } }),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("shows the URL's floor pressed, and the pressed chip clicked again lifts it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* mounted({ minSeverity: 17 })
					s.expect(role("button", { name: "ERROR and above" })).toHaveAttribute(
						"aria-pressed",
						"true",
					)
					s.expect(Locator.text("Clear all")).toExist()
					s.click(role("button", { name: "ERROR and above" })).emitted(
						LogsRailEvents.ChangedQuery({ query: { minSeverity: undefined } }),
					)
				}),
			),
		).resolves.toBeUndefined())
})
