import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"

import { Dialog, DialogEvents } from "@maple/views/kit/Dialog"
import { Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { LeavePage, Navigate } from "../../../app-requests"
import { RefreshEscalationChain } from "../../../queries/escalation"
import { DeleteChain, EscalationChainMessage as Msg, SaveChain } from "./messages"
import { LEAVE_DIALOG_ID } from "./def"

import { button, CHAIN_1, CHAIN_3, given, GONE, IN_USE, run, text } from "./scene"

const dialog = HtmlLocator.role("alertdialog")
const deleteButton = Locator.inside(dialog, button("Delete chain"))

describe("escalation chain delete and leave", () => {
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
