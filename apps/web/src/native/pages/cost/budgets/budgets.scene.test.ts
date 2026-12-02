// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Locator } from "@effect/ui/testing"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { noBudgets } from "../../../../lab/cost-budgets-fixture"
import { LAB_SOURCES, LAB_VERCEL_TEAM } from "../../../../lab/cost-fixture"
import { budgetFormHref } from "../../../../page/cost/kit/budget-format"
import { Navigate, ShowToast } from "../../../app-requests"
import { RefreshCostBudgets } from "../../../queries/cost"
import { BudgetsMessage as Msg, DeleteCostBudget, SaveBudgetEnabled } from "./messages"
import { button, dialog, given, inside, link, named, only, run, switchFor, table, text } from "./scene"
import { BUDGETS, failure } from "./states"

describe("cost budgets page", () => {
	it("a budget under its amount shows what is spent of it, its forecast, and that it is on track", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: only("All cloud spend") })
					s.expect(text("Free during the beta")).toExist()
					s.expect(inside(table, text("Monthly · All spend"))).toExist()
					s.expect(inside(table, text("$4,180.42 of $12,000.00"))).toExist()
					s.expect(inside(table, text("34%", true))).toExist()
					s.expect(inside(table, text("$8,360.84 by Nov 30"))).toExist()
					s.expect(inside(table, text("Warning at 100% forecast"))).toExist()
					s.expect(inside(table, text("Critical at 100% spend"))).toExist()
					s.expect(inside(table, text("On track"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a budget whose forecast passes its amount stands at warning before the money is spent", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: only("AWS production") })
					s.expect(
						inside(table, text("Monthly · Provider: AWS · Connected account: AWS 123456789012")),
					).toExist()
					s.expect(inside(table, text("$3,912.07 of $6,000.00"))).toExist()
					s.expect(inside(table, text("$7,824.14 by Nov 30"))).toExist()
					s.expect(inside(table, text("Warning", true))).toExist()
					s.expect(inside(table, text("On track"))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a budget that is spent stands at critical", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: only("Model spend") })
					s.expect(inside(table, text("$1,734.90 of $1,500.00"))).toExist()
					s.expect(inside(table, text("115%", true))).toExist()
					s.expect(inside(table, text("Critical", true))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a budget in another currency and period reads in its own, and one that notifies no one says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: only("Edge and CDN, EU") })
					s.expect(
						inside(table, text("Quarterly · Provider: Cloudflare · Region: eu-central-1")),
					).toExist()
					s.expect(inside(table, text("€211.30 of €900.00"))).toExist()
					s.expect(inside(table, text("by Dec 31"))).toExist()
					s.expect(inside(table, text("Notifies no one"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	// Off is off, whatever was spent: a disabled budget is not checked and opens nothing.
	it("a budget that is switched off reads Off, not the severity its spend would have", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: only("Data warehouse") })
					s.expect(inside(table, text("Off", true))).toExist()
					s.expect(inside(table, text("Critical", true))).toBeAbsent()
					s.expect(switchFor("Turn on Data warehouse")).toHaveAttribute("aria-checked", "false")
				}),
			),
		).resolves.toBeUndefined()
	})

	// Rounded up, 99.6% would read as reached beside a budget that is still on track.
	it("a budget just under its amount does not read as 100%", async () => {
		const budget = named("All cloud spend")
		const nearly = { ...budget, progress: { ...budget.progress, spent: 11_952, percent: 99.6 } }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: { budgets: [nearly] } })
					s.expect(inside(table, text("99%", true))).toExist()
					s.expect(inside(table, text("100%", true))).toBeAbsent()
					s.expect(inside(table, text("On track"))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	// An account's id means nothing to a reader: the org's sources say what reads it.
	it("an account a budget covers reads by its provider and name once the sources answer", async () => {
		const budget = { ...named("All cloud spend"), filters: { account: [LAB_VERCEL_TEAM.id] } }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: { budgets: [budget] }, sources: null })
					s.expect(
						inside(table, text(`Monthly · Connected account: ${LAB_VERCEL_TEAM.id}`)),
					).toExist()
					s.loaded("sources", LAB_SOURCES.synced.sources)
					s.expect(
						inside(table, text(`Monthly · Connected account: Vercel ${LAB_VERCEL_TEAM.slug}`)),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("with no budget yet, a manager is offered the first one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: noBudgets })
					s.expect(text("No budgets yet")).toExist()
					s.expect(link("New budget")).toHaveAttribute("href", budgetFormHref())
					s.expect(table).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a list that could not be read says so, and Try again asks for it again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ list: failure })
					s.expect(text("Couldn't load budgets")).toExist()
					s.expect(table).toBeAbsent()
					// A failure the network may cure is retried on its own as well.
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetry()) }))
					s.click(button("Try again")).expectExact(RefreshCostBudgets)
					s.resolve(RefreshCostBudgets, Component.noop)
					s.loaded("list", BUDGETS)
					s.expect(table).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Edit opens the budget's editor", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Edit AWS production")).expectExact(Navigate)
					expect(s.pending[0]?.command.args).toEqual({
						url: budgetFormHref({ budgetId: named("AWS production").id }),
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	// The save answers with the stored budget and no standing. Another manager may have changed the
	// budget since the list was read, so the switch shows the answer and the list is read again.
	it("the switch shows what the API stored at once, then reads again where the budgets stand", async () => {
		const budget = named("AWS production")
		const stored = {
			budgets: Arr.map(BUDGETS.budgets, (row) =>
				row.id === budget.id ? { ...row, enabled: false, amount: 8_000 } : row,
			),
		}
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(switchFor("Turn off AWS production")).expectExact(SaveBudgetEnabled)
					expect(s.pending[0]?.command.args).toMatchObject({ id: budget.id, enabled: false })
					// No optimistic flip: until the API answers the switch is where it was, and Edit waits.
					s.expect(switchFor("Turn off AWS production")).toHaveAttribute("aria-disabled", "true")
					s.expect(button("Edit AWS production")).toBeDisabled()
					s.expect(button("Edit Model spend")).toBeDisabled(false)
					s.resolve(
						SaveBudgetEnabled,
						Msg.SucceededToggle({ id: budget.id, enabled: false, list: stored }),
					)
					s.expectExact(RefreshCostBudgets)
					s.resolve(RefreshCostBudgets, Component.noop)
					// The write lands in the list while the read is out: the panel says it is refreshing.
					s.loaded("list", stored, { waiting: true })
					s.expect(switchFor("Turn on AWS production")).toHaveAttribute("aria-checked", "false")
					s.expect(inside(table, text("$3,912.07 of $8,000.00"))).toExist()
					s.expect(Locator.attr("aria-busy", "true")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a switch whose save is out takes no second press, and its row's Edit and Delete wait with it", async () => {
		const budget = named("AWS production")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ model: { togglingIds: [budget.id] } })
					s.expect(switchFor("Turn off AWS production")).toHaveAttribute("aria-disabled", "true")
					s.expect(button("Delete AWS production")).toBeDisabled()
					s.expect(switchFor("Turn off Model spend")).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a toggle the API refuses leaves the budget as it was and says why", async () => {
		const budget = named("AWS production")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(switchFor("Turn off AWS production")).expectExact(SaveBudgetEnabled)
					s.resolve(SaveBudgetEnabled, Msg.FailedToggle({ id: budget.id, failure })).expectExact(
						ShowToast,
					)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't update the budget",
					})
					s.resolve(ShowToast, Component.noop)
					s.expect(switchFor("Turn off AWS production")).toHaveAttribute("aria-checked", "true")
					s.expect(switchFor("Turn off AWS production")).toHaveAttribute("aria-disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("delete asks first, says the budget's incidents go with it, and removes it once the API says it is gone", async () => {
		const budget = named("Model spend")
		const without = { budgets: Arr.filter(BUDGETS.budgets, (row) => row.id !== budget.id) }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.click(button("Delete Model spend")).expectNone()
					s.expect(inside(dialog, text("Delete Model spend?"))).toExist()
					s.expect(inside(dialog, text("the incidents it opened are deleted with it"))).toExist()
					s.click(inside(dialog, button("Delete budget"))).expectExact(DeleteCostBudget)
					expect(s.pending[0]?.command.args).toMatchObject({ id: budget.id })
					// Still listed, and the dialog stays, while the request is out.
					s.expect(inside(table, text("Model spend", true))).toExist()
					s.resolve(
						DeleteCostBudget,
						Msg.SucceededDelete({ id: budget.id, list: without }),
					).expectExact(ShowToast)
					expect(s.pending[0]?.command.args).toEqual({
						type: "success",
						title: "Budget deleted",
						description: "",
					})
					s.resolve(ShowToast, Component.noop)
					s.loaded("list", without)
					s.expect(dialog).toBeAbsent()
					s.expect(inside(table, text("Model spend", true))).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a delete the API refuses keeps the budget and its dialog, and says why", async () => {
		const budget = named("Model spend")
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ model: { confirmDeleteId: budget.id } })
					s.click(inside(dialog, button("Delete budget"))).expectExact(DeleteCostBudget)
					s.resolve(DeleteCostBudget, Msg.FailedDelete({ id: budget.id, failure })).expectExact(
						ShowToast,
					)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't delete the budget",
					})
					s.resolve(ShowToast, Component.noop)
					s.expect(inside(dialog, button("Delete budget"))).toBeDisabled(false)
					s.expect(inside(table, text("Model spend", true))).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
