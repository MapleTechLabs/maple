/** The Budgets page's states, as answers and edits both page versions are drawn from. */
import {
	CloudCostPersistenceError,
	type CostBudgetListResponse,
	type CostSourceSummary,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { budgetsOf, noBudgets } from "../../../lab/cost-budgets-fixture"
import { LAB_SOURCES } from "../../../lab/cost-fixture"

/** Mid November: fifteen complete days of the month have passed. */
export const BUDGETS_NOW = Date.UTC(2026, 10, 16, 10, 0)
export const BUDGETS = budgetsOf(BUDGETS_NOW)

/** What the viewer did on the loaded page, in order, on the first budget. */
export type BudgetsEdit = "toggle" | "toggled" | "delete" | "deleting"

export type BudgetsAnswers = Readonly<{
	/** Absent: the hosted product with a session that has not answered. */
	grants?: ReadonlyArray<Policy.Permission> | undefined
	/** Self-hosted: one role, which holds every permission. */
	isSelfHosted?: boolean | undefined
	list?: Readonly<{ ok: CostBudgetListResponse }> | Readonly<{ failed: LoadFailure }> | undefined
	sources?: ReadonlyArray<CostSourceSummary> | undefined
	edits?: ReadonlyArray<BudgetsEdit> | undefined
}>

export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const failure = toLoadFailure(new CloudCostPersistenceError({ message: "Cost could not be read" }))

const listed = { ok: BUDGETS } as const

export const BUDGETS_STATES: ReadonlyArray<readonly [string, BudgetsAnswers]> = [
	["loading", { grants: ENGINEER }],
	["error", { grants: ENGINEER, list: { failed: failure } }],
	["empty", { grants: ENGINEER, list: { ok: noBudgets } }],
	["empty-member", { grants: MEMBER, list: { ok: noBudgets } }],
	["list", { grants: ENGINEER, list: listed }],
	["source-failed", { grants: ENGINEER, list: listed, sources: LAB_SOURCES.mixed.sources }],
	["list-member", { grants: MEMBER, list: listed }],
	["grants-unread", { list: listed }],
	["self-hosted", { isSelfHosted: true, list: listed }],
	["toggling", { grants: ENGINEER, list: listed, edits: ["toggle"] }],
	["refetching", { grants: ENGINEER, list: listed, edits: ["toggle", "toggled"] }],
	["delete", { grants: ENGINEER, list: listed, edits: ["delete"] }],
	["deleting", { grants: ENGINEER, list: listed, edits: ["delete", "deleting"] }],
]
