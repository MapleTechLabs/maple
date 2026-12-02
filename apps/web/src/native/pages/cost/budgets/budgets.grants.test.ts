// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { noBudgets } from "../../../../lab/cost-budgets-fixture"
import { budgetFormHref } from "../../../../page/cost/kit/budget-format"
import { ShowToast } from "../../../app-requests"
import { BudgetsMessage as Msg, SaveBudgetEnabled } from "./messages"
import { button, given, inside, link, named, run, switchFor, table, text } from "./scene"
import { failure, MEMBER } from "./states"

const DENIAL = HtmlLocator.role("group", { name: Policy.denialFor("slos:manage").message })
/** A custom role that holds Manage SLOs and budgets and nothing else. */
const SLOS_ONLY = Policy.grantsOf(["org:custom"], ["slos:manage"])

describe("cost budgets page grants", () => {
	it("whoever manages budgets gets the editor, the switch and delete", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(link("New budget")).toHaveAttribute("href", budgetFormHref())
					s.expect(link("AWS production")).toHaveAttribute(
						"href",
						budgetFormHref({ budgetId: named("AWS production").id }),
					)
					s.expect(switchFor("Turn off AWS production")).toExist()
					s.expect(button("Delete AWS production")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a custom role holding only Manage SLOs and budgets gets the editor, the switch and delete", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: SLOS_ONLY })
					s.expect(link("New budget")).toHaveAttribute("href", budgetFormHref())
					s.expect(switchFor("Turn off AWS production")).toHaveAttribute("aria-disabled", false)
					s.expect(button("Delete AWS production")).toBeDisabled(false)
					s.click(switchFor("Turn off AWS production")).expectExact(SaveBudgetEnabled)
					s.resolve(
						SaveBudgetEnabled,
						Msg.FailedToggle({ id: named("AWS production").id, failure }),
					).expectExact(ShowToast)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	// A member reads every budget and is offered no write the API would refuse.
	it("a member sees the budgets with every change locked, and who can make one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: MEMBER })
					s.expect(inside(table, text("AWS production", true))).toExist()
					s.expect(link("New budget")).toBeAbsent()
					s.expect(button("New budget")).toBeDisabled()
					s.expect(link("AWS production")).toBeAbsent()
					s.expect(switchFor("Turn off AWS production")).toHaveAttribute("aria-disabled", "true")
					s.expect(button("Edit AWS production")).toBeDisabled()
					s.expect(button("Delete AWS production")).toBeDisabled()
					s.expect(DENIAL).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with no budget yet, a member sees the first one locked with who can make it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: noBudgets, grants: MEMBER })
					s.expect(text("No budgets yet")).toExist()
					s.expect(link("New budget")).toBeAbsent()
					s.expect(button("New budget")).toBeDisabled()
					s.expect(DENIAL).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	// The list does not wait for the session; its writes do.
	it("before the session answers the budgets show with no action yet", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ grants: null })
					s.expect(inside(table, text("AWS production", true))).toExist()
					s.expect(button("New budget")).toBeAbsent()
					s.expect(link("New budget")).toBeAbsent()
					s.expect(switchFor("Turn off AWS production")).toBeAbsent()
					s.expect(button("Delete AWS production")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("without a session (self-hosted) every control is open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ isSelfHosted: true })
					s.expect(link("New budget")).toExist()
					s.expect(switchFor("Turn off AWS production")).toHaveAttribute("aria-disabled", false)
					s.expect(button("Delete AWS production")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
