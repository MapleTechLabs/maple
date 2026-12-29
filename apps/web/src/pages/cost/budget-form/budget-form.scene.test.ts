import { CostBudgetInvalidError, CostBudgetNotFoundError } from "@maple/domain/http"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { NetworkAutoRetry } from "@maple/views/kit/ErrorState"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { budgetFormOptions } from "../../../lab/cost-budgets-fixture"
import { budgetsHref } from "../shared/budget-format"
import { Navigate } from "../../../app-requests"
import { RefreshBudgetFormOptions } from "../../../queries/cost"
import { BudgetFormMessage as Msg, SaveCostBudget } from "./messages"
import { button, create, given, link, run, switchFor, text, textbox } from "./scene"
import { formFromSearch } from "./derive"
import { EDITED } from "./states"
import { budgetFormSeed } from "./fixtures"
import { failure } from "../budgets/states"

const edited = Option.getOrThrow(Option.fromNullishOr(EDITED))
const editSearch = { budgetId: edited.id }

describe("cost budget editor", () => {
	it("the lab's edited form keeps a linked currency, as the page does", () => {
		const currencyOf = (search: { currency?: string }) =>
			budgetFormSeed({
				search,
				options: { ok: { ...budgetFormOptions, currency: "EUR" } },
				edits: [{ _tag: "Text", field: "name", value: "Production" }],
			}).form?.currency
		expect(currencyOf({ currency: "USD" })).toBe("USD")
		expect(currencyOf({})).toBe("EUR")
	})

	it("a new budget reads what it can offer, and no budget", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					const args = (name: string) => Arr.findFirst(s.queryInfo, (info) => info.name === name)
					expect(Option.getOrThrow(args("options")).args).toEqual({ orgId: "org_acme" })
					expect(Option.getOrThrow(args("existing")).args).toBeUndefined()
				}),
			),
		).resolves.toBeUndefined()

		// a new budget starts with both alerts on and says what still blocks saving
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.expect(HtmlLocator.role("heading", { name: "New budget" })).toExist()
					s.expect(text("All spend in the budget's currency")).toExist()
					s.expect(switchFor("Open a warning incident")).toHaveAttribute("aria-checked", "true")
					s.expect(switchFor("Open a critical incident")).toHaveAttribute("aria-checked", "true")
					s.expect(text("Name the budget.")).toExist()
					s.expect(create).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()

		// a new budget takes the currency most of the org's cost is in, and an edit keeps its own
		const euros = { ...budgetFormOptions, currency: "EUR" }
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ options: euros })
					s.expect(HtmlLocator.role("combobox", { name: "Currency" })).toHaveText("EUR")
					const e = yield* given({ search: editSearch, existing: edited, options: euros })
					e.expect(HtmlLocator.role("combobox", { name: "Currency" })).toHaveText("USD")
					// The Cost page's link names the currency it was on.
					const linked = yield* given({ search: { currency: "USD" }, options: euros })
					linked.expect(HtmlLocator.role("combobox", { name: "Currency" })).toHaveText("USD")
				}),
			),
		).resolves.toBeUndefined()

		// a link from the Cost page opens the editor on the slice it was filtered to, and a filter can go
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { provider: ["aws"], region: ["us-east-1"] } })
					s.expect(text("Provider: AWS")).toExist()
					s.expect(text("Region: us-east-1")).toExist()
					s.click(button("Remove Provider: AWS"))
					s.expect(text("Provider: AWS")).toBeAbsent()
					s.expect(text("Region: us-east-1")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// an alert says in money when it opens
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.type(textbox("Amount"), "2000")
					s.expect(text("Opens when the month's forecast reaches $2,000.00.")).toExist()
					s.expect(text("Opens when the spend reaches $2,000.00.")).toExist()
					s.expect(text("$2,000.00 per calendar month, in UTC")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("saving sends the form as the API takes it, with only the alerts that are on, and locks the form", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: { provider: ["aws"] } })
					s.type(textbox("Name"), "  AWS production  ")
					s.type(textbox("Amount"), "6000")
					s.click(button("Quarterly"))
					s.type(textbox("Warning alert percent"), "80")
					s.click(
						Locator.inside(
							HtmlLocator.role("group", { name: "Warning alert watches" }),
							button("Spend so far"),
						),
					)
					s.click(switchFor("Open a critical incident"))
					s.click(create).expectExact(SaveCostBudget)
					expect(s.pending[0]?.command.args).toEqual({
						editingId: null,
						payload: {
							name: "AWS production",
							enabled: true,
							amount: 6000,
							currency: "USD",
							period: "quarter",
							metric: "billed",
							filters: { provider: ["aws"] },
							alerts: [
								{ severity: "warning", percent: 80, basis: "actual", destinationIds: [] },
							],
						},
					})
					// Nor can the form change under it: the save's answer would replace what was typed.
					s.expect(textbox("Name")).toBeDisabled()
					s.expect(textbox("Amount")).toBeDisabled()
					s.expect(button("Yearly")).toBeDisabled()
					s.expect(switchFor("Open a warning incident")).toHaveAttribute("aria-disabled", "true")
					s.resolve(SaveCostBudget, Msg.FailedSave({ failure }))
				}),
			),
		).resolves.toBeUndefined()

		// Until the currencies answer a new budget would be created in a guess.
		// a new budget waits for the org's currencies, and an edit does not
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ options: null })
					s.type(textbox("Name"), "x")
					s.type(textbox("Amount"), "1")
					s.expect(text("Wait for your organization's currencies to load.")).toExist()
					s.expect(create).toBeDisabled()
					s.loaded("options", budgetFormOptions)
					s.click(create).expectExact(SaveCostBudget)
					s.resolve(SaveCostBudget, Msg.FailedSave({ failure }))
					const e = yield* given({ search: editSearch, existing: edited, options: null })
					e.click(button("Save changes")).expectExact(SaveCostBudget)
					expect(e.pending[0]?.command.args).toMatchObject({ editingId: edited.id })
					e.resolve(SaveCostBudget, Msg.FailedSave({ failure }))
				}),
			),
		).resolves.toBeUndefined()

		// a failed options read says so, reads again on request, and stops holding the form
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ options: failure })
					// The error state retries a transient failure on its own, as it does on every page.
					s.expectMount(NetworkAutoRetry({ retryKey: JSON.stringify(Msg.ClickedRetryOptions()) }))
					s.type(textbox("Name"), "x")
					s.type(textbox("Amount"), "1")
					s.expect(text("Couldn't read your organization's spend")).toExist()
					s.expect(text("The currency is a guess (USD)")).toExist()
					s.expect(create).toBeDisabled(false)
					s.click(button("Try again")).expectExact(RefreshBudgetFormOptions)
					s.resolve(RefreshBudgetFormOptions, Component.noop)
					s.loaded("options", budgetFormOptions)
					s.expect(text("Couldn't read your organization's spend")).toBeAbsent()
					s.expect(create).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()

		// The API takes a dimension the form's menu does not offer: it shows beside the rest.
		// an edit shows a filter only the API can set, beside a service
		const narrowed = {
			...edited,
			filters: { ...edited.filters, usage_type: ["BoxUsage"], service: ["checkout"] },
		}
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: editSearch, existing: narrowed })
					s.expect(text("Usage type: BoxUsage")).toExist()
					s.expect(button("Remove Service: checkout")).toExist()
				}),
			),
		).resolves.toBeUndefined()

		// an edit fills the form from the budget and saves it under its id
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: editSearch, existing: edited })
					s.expect(HtmlLocator.role("heading", { name: "Edit budget" })).toExist()
					s.expect(textbox("Name")).toHaveValue("AWS production")
					s.expect(text("#finance")).toExist()
					s.click(button("Save changes")).expectExact(SaveCostBudget)
					expect(s.pending[0]?.command.args).toMatchObject({ editingId: edited.id })
					s.resolve(SaveCostBudget, Msg.FailedSave({ failure }))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a budget the org does not have, or an id that is not one, reads as not found", async () => {
		const gone = toLoadFailure(
			new CostBudgetNotFoundError({ budgetId: edited.id, message: "Budget not found" }),
		)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ search: editSearch, existing: gone })
					s.expect(text("Budget not found")).toExist()
					s.expect(link("Back to budgets")).toHaveAttribute("href", budgetsHref())
					const m = yield* given({ search: { budgetId: "not-an-id" } })
					m.expect(text("Budget not found")).toExist()
					expect(
						Option.getOrThrow(Arr.findFirst(m.queryInfo, (info) => info.name === "existing"))
							.args,
					).toBeUndefined()
				}),
			),
		).resolves.toBeUndefined()

		// a save the API refuses stays on the form with the server's words, until the form changes
		const refused = toLoadFailure(
			new CostBudgetInvalidError({
				message: "A budget or alert rule named 'AWS production' already exists; pick another name",
			}),
		)
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.type(textbox("Name"), "AWS production")
					s.type(textbox("Amount"), "100")
					s.click(create).expectExact(SaveCostBudget)
					s.resolve(SaveCostBudget, Msg.FailedSave({ failure: refused }))
					s.expect(text("Couldn't save the budget")).toExist()
					s.expect(text("already exists; pick another name")).toExist()
					s.expect(create).toBeDisabled(false)
					s.type(textbox("Name"), "AWS production 2")
					s.expect(text("Couldn't save the budget")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()

		// a saved budget goes back to the list with a word on what happened
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given()
					s.type(textbox("Name"), "x")
					s.type(textbox("Amount"), "1")
					s.click(create).expectExact(SaveCostBudget)
					s.resolve(SaveCostBudget, Msg.SucceededSave({ budget: edited })).expectExact(Navigate)
					expect(s.pending[0]?.command.args).toEqual({
						url: budgetsHref(),
						isReplace: true,
						toast: { type: "success", title: "Budget created", description: "" },
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("leaving asks only while the budget differs from the one it opened with", () =>
	expect(
		run(
			Effect.gen(function* () {
				const s = yield* given({ search: editSearch, existing: edited })
				expect(s.subscriptions).toContain("blocking:false")
				s.type(textbox("Name"), "Another name")
				expect(s.subscriptions).toContain("blocking:true")
				s.type(textbox("Name"), edited.name)
				expect(s.subscriptions).toContain("blocking:false")
			}),
		),
	).resolves.toBeUndefined())

it("a new budget asks about a currency other than the one it opened in", () =>
	expect(
		run(
			Effect.gen(function* () {
				const picked = (currency: string) =>
					given({
						options: { ...budgetFormOptions, currency: "EUR" },
						model: { form: { ...formFromSearch({}), currency }, isCurrencyPicked: true },
					})
				expect((yield* picked("USD")).subscriptions).toContain("blocking:true")
				expect((yield* picked("EUR")).subscriptions).toContain("blocking:false")
			}),
		),
	).resolves.toBeUndefined())
