// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { FLOWS } from "../../../../model/alerts/flows/test-fixtures"
import { RefreshAlertFlows } from "../../../../queries/alert-flows"
import { flowsListFixtureProps } from "./fixtures"
import { FlowsListPageNoDeps } from "./FlowsListPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const entered = HtmlScene.make(FlowsListPageNoDeps, flowsListFixtureProps("org_story"))

describe("alert flows list", () => {
	it("lists each flow with its mode and latest run, and offers a new one", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered
					s.loaded("flows", FLOWS)
					s.expect(HtmlLocator.role("table", { name: "Alert flows" })).toExist()
					s.expect(HtmlLocator.role("link", { name: "Checkout outage" })).toExist()
					s.expect(HtmlLocator.role("link", { name: "New flow" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an org with no flows gets the templates to start from", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered
					s.loaded("flows", [])
					s.expect(Locator.text("No alert flows yet")).toExist()
					s.expect(HtmlLocator.role("link", { name: /Correlated outage/ })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed list reads again on Try again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered
					s.loadFailed("flows", toLoadFailure(new Error("network")))
					s.expect(Locator.text("Couldn't load alert flows")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(
						RefreshAlertFlows.make({}),
					)
					s.resolve(RefreshAlertFlows, Component.noop)
					s.loaded("flows", FLOWS)
				}),
			),
		).resolves.toBeUndefined())
})
