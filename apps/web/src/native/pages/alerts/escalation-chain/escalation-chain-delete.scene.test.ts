// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { ORG } from "../../../../page/kit/alert-test-rows"
import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { Array as Arr, Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { LeavePage, Navigate } from "../../../app-requests"
import { RefreshEscalationChain } from "../../../queries/escalation"
import { DeleteChain, EscalationChainMessage as Msg, SaveChain } from "./messages"
import { ENTRY_MODEL, LEAVE_DIALOG_ID } from "./def"
import { EscalationChainPageNoDeps } from "./EscalationChainPage"
import { chainFixtureProps } from "./fixtures"
import { ENGINEER, EVERYDAY, routeIdOf } from "./states"
import { button, CHAIN_1, CHAIN_3, given, GONE, IN_USE, run, text } from "./scene"

const dialog = HtmlLocator.role("alertdialog")
const deleteButton = Locator.inside(dialog, button("Delete chain"))

describe("escalation chain delete and leave", () => {
	it("delete lists the rules that would stop escalating and holds the delete while they use it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: CHAIN_1 })
					s.click(button("Delete chain"))
					s.expect(text("These rules would stop escalating")).toExist()
					s.expect(text("Checkout p95")).toExist()
					s.expect(deleteButton).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chain one rule starts is refused in the singular", async () => {
		const first = CHAIN_1
		expect(first).toBeDefined()
		if (first === undefined) return
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: { ...first, rule_ids: Arr.take(first.rule_ids, 1) } })
					s.click(button("Delete chain"))
					s.expect(text("This rule would stop escalating")).toExist()
					s.expect(deleteButton).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a delete the API refuses reads the chain again, and an edit in progress stays", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: CHAIN_3 })
					s.type(HtmlLocator.label("Name"), "Payments")
					s.click(button("Delete chain"))
					s.click(deleteButton).expectExact(DeleteChain)
					s.resolve(DeleteChain, Msg.FailedDeleteChain({ failure: IN_USE }))
					s.expectExact(RefreshEscalationChain).resolve(RefreshEscalationChain, Component.noop)
					s.expect(text("Remove it from the rule's severity tiers first")).toExist()
					// The re-read brings the rules, never the form.
					s.expect(HtmlLocator.label("Name")).toHaveValue("Payments")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an unused chain deletes and goes back to Routing, as it does when it was deleted elsewhere first", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					for (const answer of [
						Msg.SucceededDeleteChain(),
						Msg.FailedDeleteChain({ failure: GONE }),
					]) {
						const s = yield* given({ existing: CHAIN_3 })
						s.click(button("Delete chain"))
						s.click(deleteButton).expectExact(DeleteChain)
						s.resolve(DeleteChain, answer)
						s.expectExact(Navigate)
						expect(s.pending[0]?.command.args).toMatchObject({
							url: "/alerts/routing",
							isReplace: true,
							toast: { title: "Escalation chain deleted" },
						})
						s.resolve(Navigate, Component.noop)
					}
				}),
			),
		).resolves.toBeUndefined()
	})

	it("notes are saved with the chain, and refused past 500 characters", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: CHAIN_1 })
					s.type(HtmlLocator.label("Notes"), Str.repeat(501)("x"))
					s.click(button("Save chain"))
					expect(s.pending).toHaveLength(0)
					s.expect(text("Keep the notes to 500 characters")).toExist()
					s.type(HtmlLocator.label("Notes"), "Rollback notes")
					s.click(button("Save chain")).expectExact(SaveChain)
					expect(s.pending[0]?.command.args).toMatchObject({
						payload: { description: "Rollback notes" },
					})
					s.resolve(SaveChain, Msg.FailedSaveChain({ failure: GONE }))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Cancel leaves at once with nothing to lose, and asks first over unsaved edits", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: CHAIN_1 })
					s.click(button("Cancel")).expectExact(Navigate)
					expect(s.pending[0]?.command.args).toMatchObject({ url: "/alerts/routing" })
					s.resolve(Navigate, Component.noop)
					const wait = HtmlLocator.label("Step 1 wait, in minutes")
					// An edit put back is no edit.
					s.type(wait, "20").type(wait, "10")
					s.click(button("Cancel")).expectExact(Navigate)
					s.resolve(Navigate, Component.noop)
					s.type(wait, "20")
					s.click(button("Cancel"))
					expect(s.pending).toHaveLength(0)
					s.expect(text("Unsaved changes")).toExist()
					s.childEmit(Dialog, LEAVE_DIALOG_ID, DialogEvents.RequestedClose())
					s.expect(text("Unsaved changes")).toBeAbsent()
					s.click(button("Cancel"))
					s.click(button("Discard changes")).expectExact(LeavePage)
					expect(s.pending[0]?.command.args).toEqual({ url: "/alerts/routing", isReplace: false })
					s.resolve(LeavePage, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a link or Back the shell held asks the same, and leaves for where it was going", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						EscalationChainPageNoDeps,
						chainFixtureProps(ORG, { chainId: routeIdOf(EVERYDAY) }),
					)
					s.given(ENTRY_MODEL, {
						grants: ENGINEER,
						existing: EVERYDAY,
						members: [],
						schedules: [],
						destinations: [],
						rules: { _tag: "Rows", rows: [] },
					})
					s.send(Msg.BlockedNavigation({ url: "/alerts" }))
					expect(s.model.isLeaveOpen).toBe(true)
					s.send(Msg.ClickedDiscard()).expectExact(LeavePage)
					expect(s.pending[0]?.command.args).toEqual({ url: "/alerts", isReplace: false })
					s.resolve(LeavePage, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a chain deleted elsewhere reads as not found, with the way back and nothing to retry", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: GONE })
					s.expect(text("Escalation chain not found")).toExist()
					s.expect(HtmlLocator.role("link", { name: "Back to routing" })).toHaveAttribute(
						"href",
						"/alerts/routing",
					)
					s.expect(button("Try again")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
		// Deleted while it was being edited: the save says so.
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: CHAIN_1 })
					s.click(button("Save chain")).resolve(SaveChain, Msg.FailedSaveChain({ failure: GONE }))
					s.expect(text("This chain no longer exists")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a link with a malformed chain id says the chain was not found, under the heading a deleted one gets", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					for (const chainId of ["nope", "esc_notAChainId"]) {
						const s = yield* given({ chainId })
						s.expect(text("Escalation chain not found")).toExist()
						s.expect(HtmlLocator.role("heading", { name: "Escalation chain" })).toExist()
						s.expect(HtmlLocator.role("heading", { name: "New escalation chain" })).toBeAbsent()
					}
				}),
			),
		).resolves.toBeUndefined()
	})
})
