// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import { triggerId } from "@maple/views/ui/overlay/popup-state.helpers"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { chainDestinationUuid } from "../../../../page/alerts/shared/escalation-test-fixtures"
import { Navigate } from "../../../app-requests"
import { insertButtonId, menuIdOf, removeTargetButtonId } from "./def"
import { FocusChainElement, SaveChain } from "./messages"
import { button, CHAIN_1, given, run, text } from "./scene"

const SLACK = `destination:${chainDestinationUuid(1)}`
const PAGER_DUTY = `destination:${chainDestinationUuid(2)}`

type S = Effect.Success<ReturnType<typeof given>>

const pick = (s: S, key: string, value: string) =>
	s.childEmit(Menu, menuIdOf("targets", key), MenuEvents.SelectedItem({ value }))
const act = (s: S, key: string, value: string) =>
	s.childEmit(Menu, menuIdOf("actions", key), MenuEvents.SelectedItem({ value }))

/** The focus move the last edit asked for, answered so the scene goes on. */
const focused = (s: S, id: string) => {
	s.expectExact(FocusChainElement)
	expect(s.pending[0]?.command.args).toEqual({ id })
	s.resolve(FocusChainElement, Component.noop)
}

/** The steps' keys, top to bottom, read from their actions menus' trigger ids. */
const expectSteps = (s: S, keys: ReadonlyArray<string>) =>
	Arr.forEach(keys, (key, index) => {
		s.expect(button(`Actions for step ${index + 1}`)).toHaveAttribute(
			"id",
			triggerId(menuIdOf("actions", key)),
		)
	})

describe("escalation chain editor", () => {
	it("a new chain reads as a sentence from the start card to the end card", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(text("New escalation chain")).toExist()
					s.expect(text("When an alert escalates to this chain")).toExist()
					s.expect(text("Notify")).toExist()
					// Nothing follows the last step of a chain that does not repeat.
					s.expect(text("minutes, then stop")).toExist()
					s.expect(text("If nobody acknowledges, repeat the chain")).toExist()
					s.expect(button("Cancel")).toExist()
					s.expect(button("Create chain")).toExist()
					s.type(HtmlLocator.label("If nobody acknowledges, repeat the chain"), "2")
					s.expect(text("minutes for an acknowledgement, then repeat")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("builds a chain: add steps, insert between, reorder, remove, then save back to Routing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.type(HtmlLocator.label("Name"), "Checkout on-call")
					pick(s, "s0", SLACK)
					s.click(button("Add a step at the end"))
					focused(s, triggerId(menuIdOf("targets", "s1")))
					pick(s, "s1", PAGER_DUTY)
					s.type(HtmlLocator.label("Step 1 wait, in minutes"), "5")
					s.expect(text("Slack #alerts-api")).toExist()
					s.expect(text("minutes for an acknowledgement")).toExist()
					// The + between the two cards puts a new step in the middle.
					s.click(button("Add a step after step 1"))
					focused(s, triggerId(menuIdOf("targets", "s2")))
					s.expect(button("Actions for step 3")).toExist()
					expectSteps(s, ["s0", "s2", "s1"])
					act(s, "s1", "up")
					focused(s, triggerId(menuIdOf("actions", "s1")))
					act(s, "s1", "up")
					focused(s, triggerId(menuIdOf("actions", "s1")))
					act(s, "s2", "remove")
					focused(s, triggerId(menuIdOf("actions", "s0")))
					expectSteps(s, ["s1", "s0"])
					s.expect(button("Actions for step 3")).toBeAbsent()
					s.click(button("Create chain")).expectExact(SaveChain)
					expect(s.pending[0]?.command.args).toMatchObject({
						editingId: null,
						payload: {
							name: "Checkout on-call",
							steps: [{ wait_minutes: 10 }, { wait_minutes: 5 }],
						},
					})
					s.resolve(SaveChain, { _tag: "SucceededSaveChain" })
					s.expectExact(Navigate)
					expect(s.pending[0]?.command.args).toMatchObject({
						url: "/alerts/routing",
						isReplace: true,
						toast: { title: "Escalation chain created" },
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a step edit moves focus to where the work continues", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Add a step at the end"))
					// A new step: its Add button, so its targets come next.
					focused(s, triggerId(menuIdOf("targets", "s1")))
					act(s, "s0", "duplicate")
					focused(s, triggerId(menuIdOf("targets", "s2")))
					// A removed step: the step before it, or the + that now leads the chain.
					act(s, "s1", "remove")
					focused(s, triggerId(menuIdOf("actions", "s2")))
					act(s, "s0", "remove")
					focused(s, insertButtonId(0))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("removing a target moves focus to the chip that takes its place, or to the step's Add button", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					pick(s, "s0", SLACK)
					pick(s, "s0", PAGER_DUTY)
					// The first of two: the one after it, which now leads the step.
					s.click(button("Stop notifying Slack #alerts-api on step 1"))
					focused(s, removeTargetButtonId("s0", PAGER_DUTY))
					s.expect(button("Stop notifying Slack #alerts-api on step 1")).toBeAbsent()
					s.expect(button("Stop notifying PagerDuty Checkout on step 1")).toHaveAttribute(
						"id",
						removeTargetButtonId("s0", PAGER_DUTY),
					)
					// The last one: the Add button that follows the chips.
					s.click(button("Stop notifying PagerDuty Checkout on step 1"))
					focused(s, triggerId(menuIdOf("targets", "s0")))
					// A value that names no target adds nothing.
					pick(s, "s0", "destination:")
					s.expect(button(/^Stop notifying/u)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("saving with missing fields shows each problem and sends nothing", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Create chain"))
					expect(s.pending).toHaveLength(0)
					s.expect(text("Name the chain")).toExist()
					s.expect(text("Pick at least one destination, person or schedule")).toExist()
					s.expect(text("Fix the highlighted fields to save the chain.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an existing chain fills the form, previews itself and lists the rules that use it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: CHAIN_1 })
					s.expect(HtmlLocator.label("Name")).toHaveValue("Checkout on-call")
					s.expect(text("Used by 2 rules")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Checkout errors" })).toExist()
					s.expect(
						text(
							"Slack #alerts-api, then PagerDuty Checkout after 10m, then Email on-call after 15m; repeats twice",
						),
					).toExist()
					s.type(HtmlLocator.label("Name"), "Checkout")
					s.click(button("Save chain")).expectExact(SaveChain)
					expect(s.pending[0]?.command.args).toMatchObject({ payload: { name: "Checkout" } })
					s.resolve(SaveChain, { _tag: "SucceededSaveChain" })
					s.expectExact(Navigate)
					// Back to the list, which reads the saved name and rules fresh.
					expect(s.pending[0]?.command.args).toMatchObject({
						url: "/alerts/routing",
						toast: { title: "Escalation chain saved" },
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
