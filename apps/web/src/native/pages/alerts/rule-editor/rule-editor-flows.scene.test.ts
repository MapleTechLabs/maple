// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The rule editor in the alertFlows rollout: the Notify card's way into a flow, and a rule a live
// flow routes, which keeps its own notifications as the fallback.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { newFlowHref } from "../../../model/alerts/flows/data"
import { FLOW } from "../../../model/alerts/flows/test-fixtures"
import { SHADOW_MODE } from "../../../model/alerts/flows/kinds"
import { ruleId, ruleRow } from "../../../model/kit/alert-test-rows"
import { RefreshAlertFlows } from "../../../queries/alert-flows"
import { button, EDITING, given, run, story, text } from "./scene"
import type { EditorAnswers } from "./states"

const WITH_FLOWS: EditorAnswers = { ...EDITING, hasAlertFlows: true }
const NOTIFY_OPEN = { expandedCards: ["notify" as const] }
const ADD_STEPS_PROMPT = "Need to wait, correlate or investigate before notifying?"
const addSteps = HtmlLocator.role("link", { name: "Add steps" })
const flowLink = HtmlLocator.role("link", { name: FLOW.name })

const isReadingFlows = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }) =>
	Arr.some(s.queryInfo, (info) => info.name === "flows" && info.args !== undefined)

describe("alert rule editor, alert flows", () => {
	it("Add steps under the Notify card opens a flow seeded with this rule", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...WITH_FLOWS, flows: [] }, NOTIFY_OPEN)
					s.expect(text(ADD_STEPS_PROMPT)).toExist()
					s.expect(addSteps).toHaveAttribute("href", newFlowHref({ fromRule: ruleId(2) }))
					expect(isReadingFlows(s)).toBe(true)
				}),
			),
		).resolves.toBeUndefined())

	it("a rule a live flow reads shows Routed by above its own notifications, kept as the fallback", () =>
		expect(
			run(
				Effect.gen(function* () {
					const routed = yield* given({ ...WITH_FLOWS, flows: [FLOW] }, NOTIFY_OPEN)
					routed.expect(flowLink).toExist()
					routed.expect(text("Routed by Checkout outage")).toExist()
					routed.expect(text(ADD_STEPS_PROMPT)).toBeAbsent()
					routed.expect(button(/Add destination/)).toExist()
					// With no destination of its own, the rule alerts nobody once the flow stops: Save is blocked.
					const bare = { ...WITH_FLOWS, rules: [ruleRow(2, { destination_ids_json: [] })] }
					const routedBare = yield* given({ ...bare, flows: [FLOW] }, NOTIFY_OPEN)
					routedBare.expect(text("Routed by Checkout outage")).toExist()
					routedBare.expect(button(/Add destination/)).toExist()
					routedBare.expect(text("Fix before saving:")).toExist()
					// A disabled flow routes nothing: the rule keeps its own notifications.
					const off = yield* given(
						{ ...WITH_FLOWS, flows: [{ ...FLOW, enabled: false }] },
						NOTIFY_OPEN,
					)
					off.expect(flowLink).toBeAbsent()
					off.expect(addSteps).toExist()
					// A shadow flow only watches: the rule keeps its own notifications.
					const shadow = yield* given(
						{ ...WITH_FLOWS, flows: [{ ...FLOW, mode: SHADOW_MODE }] },
						NOTIFY_OPEN,
					)
					shadow.expect(flowLink).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("flows that could not be read say so, and Try again reads them again", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ ...WITH_FLOWS, flows: null }, NOTIFY_OPEN)
					s.expect(
						Locator.text(
							"Couldn't load alert flows, so whether one routes this rule is unknown.",
						),
					).toExist()
					s.click(button("Try again")).expectExact(RefreshAlertFlows)
					s.resolve(RefreshAlertFlows, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("outside the alertFlows rollout the editor shows no flow entry point and reads no flows", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(EDITING, NOTIFY_OPEN)
					s.expect(addSteps).toBeAbsent()
					expect(isReadingFlows(s)).toBe(false)
				}),
			),
		).resolves.toBeUndefined())

	it("a flow-routed rule with no destinations of its own opens Notify as missing, like any rule", () =>
		expect(
			run(
				Effect.gen(function* () {
					const bare = { ...WITH_FLOWS, rules: [ruleRow(2, { destination_ids_json: [] })] }
					const read = yield* story({ ...bare, flows: [FLOW] })
					expect(read.model.expandedCards).toContain("notify")
					// The flows answering after the draft opened leave Notify open.
					const late = yield* story(bare)
					late.loaded("flows", [FLOW])
					expect(late.model.expandedCards).toContain("notify")
				}),
			),
		).resolves.toBeUndefined())
})
