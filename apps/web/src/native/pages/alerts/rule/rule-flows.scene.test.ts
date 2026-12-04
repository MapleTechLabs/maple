// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// In the alertFlows rollout the rule page names the live flow that routes the rule in place of its
// destinations, and says so when the flows could not be read.
import type { V2AlertFlow } from "@maple/domain/http/v2"
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { flowHref } from "../../../model/alerts/flows/data"
import { FLOW } from "../../../model/alerts/flows/test-fixtures"
import { SHADOW_MODE } from "../../../model/alerts/flows/kinds"
import { NOW, ORG, ruleRow, stateRow } from "../../../model/kit/alert-test-rows"
import { RefreshAlertFlows } from "../../../queries/alert-flows"
import { bareRulePage, rulePreview } from "./fixture-wire"
import { fixtureWindow, ruleFixtureProps, ruleSeed } from "./fixtures"
import { RulePageNoDeps } from "./RulePage"
import { ENGINEER } from "./states"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const rows = <A>(value: ReadonlyArray<A>) => ({ _tag: "Rows" as const, rows: value })

/** Rule 2 with its reads answered; the flows as `flows` says (`"failed"`: the read failed). */
const loaded = (hasAlertFlows: boolean, flows: ReadonlyArray<V2AlertFlow> | "failed") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(RulePageNoDeps, ruleFixtureProps(ORG, { hasAlertFlows }))
		const reads = {
			window: { window: fixtureWindow({}), nowMs: NOW },
			rules: rows([ruleRow(2)]),
			incidents: rows([]),
			states: [stateRow(2)],
			destinations: [],
			grants: ENGINEER,
			chartRuntime: {},
			themeColors: {},
			silences: [],
			deliveries: [],
			checks: bareRulePage([]),
			preview: { ...rulePreview(), series: [] },
		}
		s.given(ruleSeed({}), flows === "failed" || !hasAlertFlows ? reads : { ...reads, flows })
		if (hasAlertFlows && flows === "failed") s.loadFailed("flows", toLoadFailure(new Error("down")))
		return s
	})

const flowLink = HtmlLocator.role("link", { name: FLOW.name })
const unknown = Locator.text("Couldn't load alert flows, so whether one routes this rule is unknown.")

describe("alert rule page, alert flows", () => {
	it("a live flow that reads the rule shows Routed by in place of its destinations", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded(true, [FLOW])
					s.expect(flowLink).toHaveAttribute("href", flowHref(FLOW.id))
					s.expect(Locator.text("Destinations")).toBeAbsent()
					// A shadow flow only watches: the rule keeps its own destinations.
					const shadow = yield* loaded(true, [{ ...FLOW, mode: SHADOW_MODE }])
					shadow.expect(flowLink).toBeAbsent()
					shadow.expect(Locator.text("Destinations")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("flows that could not be read say so, and Try again reads them again", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded(true, "failed")
					s.expect(unknown).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(RefreshAlertFlows)
					s.resolve(RefreshAlertFlows, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("outside the alertFlows rollout the page reads no flows and keeps the destinations", async () => {
		await expect(
			scene(
				Effect.gen(function* () {
					const s = yield* loaded(false, [])
					s.expect(unknown).toBeAbsent()
					s.expect(Locator.text("Destinations")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
