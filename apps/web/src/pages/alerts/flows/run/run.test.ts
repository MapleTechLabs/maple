import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"

import { FLOW, RUN } from "../../model/flows/test-fixtures"
import { RefreshAlertFlows } from "../../../../queries/alert-flows"
import { flowRunFixtureProps } from "./fixtures"
import { FlowRunPageNoDeps } from "./FlowRunPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The page entered with the fixture run read; its flow not yet. */
const entered = Effect.gen(function* () {
	const s = yield* HtmlScene.make(FlowRunPageNoDeps, flowRunFixtureProps("org_story"))
	s.loaded("run", RUN)
	return s
})

describe("alert flow run page", () => {
	it("a flow that could not be read says so and reads again on Try again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered
					s.loadFailed("flow", toLoadFailure(new Error("network")))
					s.expect(Locator.text("Couldn't load this run's flow")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(
						RefreshAlertFlows.make({}),
					)
					s.resolve(RefreshAlertFlows, Component.noop)
					s.loaded("flow", FLOW)
					s.expect(Locator.text("Couldn't load this run's flow")).toBeAbsent()
					s.expect(HtmlLocator.role("heading", { name: /Checkout outage/ })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a run of a rule without a group reads as all, not as the stored placeholder", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(FlowRunPageNoDeps, flowRunFixtureProps("org_story"))
					s.loaded("run", { ...RUN, group_key: "__total__" })
					s.loaded("flow", FLOW)
					s.expect(Locator.text("all")).toExist()
					s.expect(Locator.text("__total__")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
