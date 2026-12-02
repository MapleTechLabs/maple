// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Budgets page's component: props, Model, reads, and what is derived from them. */
import { AlertRuleId, type CostBudgetStatus } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Html } from "@effect/ui/html"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { nativePageProps } from "../../../context"
import { ListCostBudgets, ReadCostSources } from "../../../queries/cost"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { BudgetsMessage as Msg } from "./messages"

// `/cost/budgets`: the org's cost budgets, each a hidden alert rule that measures a slice of spend
// against an amount per period. Every member reads them; `slos:manage` changes them.

export const BudgetsProps = nativePageProps({})
export type BudgetsProps = typeof BudgetsProps.Type

export const BUDGETS_BREADCRUMBS: ReadonlyArray<BreadcrumbEntry> = [
	{ label: "Cloud cost", href: "/cost" },
	{ label: "Budgets", isPageHeading: true },
]

export const DELETE_DIALOG_ID = "cost-budget-delete"

export const BudgetsDef = Html.component({
	name: "CostBudgetsPage",
	props: BudgetsProps,
	model: Schema.Struct({
		/** The budgets whose switch has a save in flight. */
		togglingIds: Schema.Array(AlertRuleId),
		/** The budget the delete dialog asks about; the dialog is open while it is set. */
		confirmDeleteId: Schema.NullOr(AlertRuleId),
		deletingId: Schema.NullOr(AlertRuleId),
	}),
	message: Msg,
	queries: {
		// Every member may read budgets, so the list does not wait for the session.
		list: { query: ListCostBudgets, args: ({ props }) => ({ orgId: props.context.orgId }) },
		sources: { query: ReadCostSources, args: ({ props }) => ({ orgId: props.context.orgId }) },
		// Self-hosted mode has no session and holds every permission.
		grants: {
			query: ReadSessionGrants,
			args: ({ props }) => (props.context.requiresSession ? { orgId: props.context.orgId } : undefined),
		},
	},
})

export type Queries = Parameters<Parameters<typeof BudgetsDef.view>[0]>[0]["queries"]
export type BudgetsModel = Parameters<Parameters<typeof BudgetsDef.view>[0]>[1]

export const ENTRY_MODEL: BudgetsModel = { togglingIds: [], confirmDeleteId: null, deletingId: null }

export const valueOf = <A, E>(result: AsyncResult.AsyncResult<A, E>): A | null =>
	AsyncResult.isSuccess(result) ? result.value : null

/** The viewer's grants: all of them without a session, none before it answers. */
export const grantsOf = (props: BudgetsProps, grants: Queries["grants"]): ReadonlyArray<Policy.Permission> =>
	!props.context.requiresSession ? Policy.allPermissions : (valueOf(grants) ?? [])

/** False until the session answers: the page offers no write before it knows who may. */
export const isGrantsReadOf = (props: BudgetsProps, grants: Queries["grants"]): boolean =>
	!props.context.requiresSession || valueOf(grants) !== null

/** The budgets on screen, newest first; null until the list answers. */
export const budgetsOf = (list: Queries["list"]): ReadonlyArray<CostBudgetStatus> | null =>
	valueOf(list)?.budgets ?? null

export const budgetById = (list: Queries["list"], id: AlertRuleId | null): CostBudgetStatus | undefined =>
	Option.getOrUndefined(Arr.findFirst(budgetsOf(list) ?? [], (budget) => budget.id === id))

/** Whether any alert of the budget tells someone: with none, its incidents open unannounced. */
export const notifiesSomeone = (budget: CostBudgetStatus): boolean =>
	Arr.some(budget.alerts, (alert) => alert.destinationIds.length > 0)
