/** The budget editor's states, as answers and edits both page versions are drawn from. */
import type { AlertSeverity, CostBudget } from "@maple/domain/http"
import type * as Policy from "@maple/domain/policy"
import type { AlertDestinationRow } from "@maple/web-data/collections/alerts"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { budgetDestinationsOf, budgetFormOptions } from "../../../lab/cost-budgets-fixture"
import type { BudgetFormOptions as FormOptions } from "../../../queries/cost"
import type { CostBudgetNewSearch } from "../../../route/search"
import { BUDGETS, BUDGETS_NOW, ENGINEER, failure, MEMBER } from "../budgets/states"
import { Option } from "effect"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

/** What the viewer did on the form, in order. */
export type BudgetFormEdit =
	| Readonly<{ _tag: "Text"; field: "name" | "amount"; value: string }>
	| Readonly<{ _tag: "Percent"; severity: AlertSeverity; value: string }>
	| Readonly<{ _tag: "ToggleAlert"; severity: AlertSeverity }>
	| Readonly<{ _tag: "Save" }>
	| Readonly<{ _tag: "SaveFailed"; failure: LoadFailure }>

export type BudgetFormAnswers = Readonly<{
	search?: CostBudgetNewSearch | undefined
	/** Absent: the session has not answered; `null`: it could not be read. */
	grants?: ReadonlyArray<Policy.Permission> | null | undefined
	isSelfHosted?: boolean | undefined
	existing?: Answer<CostBudget>
	options?: Answer<FormOptions>
	destinations?: ReadonlyArray<AlertDestinationRow> | undefined
	edits?: ReadonlyArray<BudgetFormEdit> | undefined
}>

export const ORG = "org_acme"
export const DESTINATIONS = budgetDestinationsOf(ORG, BUDGETS_NOW)
export const EDITED = BUDGETS.budgets[1] ?? BUDGETS.budgets[0]
export const ONE_CURRENCY: FormOptions = { ...budgetFormOptions, currencies: ["USD"] }
export const goneFailure: LoadFailure = {
	...failure,
	code: "cost_budget_not_found",
	message: "Budget not found.",
}
export const forbiddenFailure: LoadFailure = {
	...failure,
	code: "cost_budget_forbidden",
	message:
		"This needs the Manage SLOs and budgets permission. Admin and Engineer have it. Ask an admin for access.",
}
export const takenFailure: LoadFailure = {
	...failure,
	code: "cost_budget_name_taken",
	message: "A budget with this name already exists.",
}

const ready = {
	grants: ENGINEER,
	destinations: DESTINATIONS,
	options: { ok: budgetFormOptions },
} as const satisfies BudgetFormAnswers

const edit = (fields: BudgetFormAnswers = {}): BudgetFormAnswers => ({
	...ready,
	search: { budgetId: EDITED?.id },
	existing: Option.getOrUndefined(Option.map(Option.fromUndefinedOr(EDITED), (EDITED) => ({ ok: EDITED }))),
	...fields,
})

const typed: ReadonlyArray<BudgetFormEdit> = [
	{ _tag: "Text", field: "name", value: "AWS us-east-1" },
	{ _tag: "Text", field: "amount", value: "4000" },
]
const PREFILL: CostBudgetNewSearch = { provider: ["aws"], region: ["us-east-1"] }

export const BUDGET_FORM_STATES: ReadonlyArray<readonly [string, BudgetFormAnswers]> = [
	["loading", { destinations: DESTINATIONS, options: { ok: budgetFormOptions } }],
	["denied", { ...ready, grants: MEMBER }],
	["grants-unknown", { ...ready, grants: null }],
	["self-hosted", { ...ready, isSelfHosted: true, grants: undefined }],
	["new", ready],
	["one-currency", { ...ready, options: { ok: ONE_CURRENCY } }],
	["awaiting-options", { ...ready, options: undefined }],
	["options-failed", { ...ready, options: { failed: failure } }],
	["destinations-syncing", { ...ready, destinations: undefined }],
	["prefilled", { ...ready, search: PREFILL, edits: typed }],
	[
		"invalid",
		{
			...ready,
			edits: [
				{ _tag: "Text", field: "amount", value: "-20" },
				{ _tag: "Percent", severity: "warning", value: "0" },
				{ _tag: "ToggleAlert", severity: "critical" },
			],
		},
	],
	["saving", { ...ready, search: PREFILL, edits: [...typed, { _tag: "Save" }] }],
	[
		"save-failed",
		{
			...ready,
			search: PREFILL,
			edits: [...typed, { _tag: "Save" }, { _tag: "SaveFailed", failure: takenFailure }],
		},
	],
	[
		"save-forbidden",
		{
			...ready,
			grants: null,
			search: PREFILL,
			edits: [...typed, { _tag: "Save" }, { _tag: "SaveFailed", failure: forbiddenFailure }],
		},
	],
	["edit", edit()],
	["edit-loading", edit({ existing: undefined })],
	["edit-failed", edit({ existing: { failed: failure } })],
	["edit-gone", edit({ existing: { failed: goneFailure } })],
	["edit-options-failed", edit({ options: { failed: failure } })],
	["bad-id", { ...ready, search: { budgetId: "not-a-budget" } }],
]
