/** `/cost/budgets`: the org's cost budgets and where each stands in its current period. */
import { Component } from "effect/ui"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { AsyncResult } from "effect/reactivity"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { DashboardPage } from "../../../kit/DashboardPage"
import { ListEmpty } from "../../../kit/ListEmpty"
import { ListCostBudgets, ReadCostSources, RefreshCostBudgets } from "../../../queries/cost"
import { ReadSessionGrants } from "../../../queries/session-grants"
import { BetaNotice } from "../BetaNotice"
import {
	BUDGETS_BREADCRUMBS,
	budgetById,
	BudgetsDef,
	budgetsOf,
	type BudgetsModel,
	DELETE_DIALOG_ID,
	ENTRY_MODEL,
	grantsOf,
	isGrantsReadOf,
	type Queries,
	valueOf,
} from "./def"
import { BudgetsMessage as Msg, DeleteCostBudget, SaveBudgetEnabled } from "./messages"
import { budgetsUpdate } from "./update"
import { BudgetsTable, type BudgetsView, type H, NewBudgetButton, showsActions } from "./view"

const DESCRIPTION =
	"An amount per month, quarter or year over a slice of spend. A budget opens an alert incident when the spend, or its forecast, reaches a percent of it."

const failureOf = (list: Queries["list"]): LoadFailure | null =>
	AsyncResult.matchWithError(list, {
		onInitial: () => null,
		onError: (failure): LoadFailure | null => failure,
		onDefect: (defect): LoadFailure | null => toLoadFailure(defect),
		onSuccess: () => null,
	})

/** Nothing set up yet: what a budget is, and the way to the first one for who may make it. */
const OnRamp = (h: H, v: BudgetsView) =>
	ListEmpty(h, {
		icon: "GaugeIcon",
		title: "No budgets yet",
		description: [
			"Set an amount for all spend or for one provider, service or account. Maple tells you when the spend, or its forecast for the period, gets there.",
		],
		actions: showsActions(v) ? [NewBudgetButton(h, v)] : [],
		docs: "cost",
	})

const ListBody = (h: H, v: BudgetsView, list: Queries["list"]) => {
	const failure = failureOf(list)
	if (failure !== null)
		return [ErrorState(h, { failure, title: "Couldn't load budgets", onRetry: Msg.ClickedRetry() })]
	const budgets = budgetsOf(list)
	if (budgets === null) return [SkeletonList(h, { rows: 4, label: "Loading budgets" })]
	if (budgets.length === 0) return [OnRamp(h, v)]
	const isRefetching = AsyncResult.isSuccess(list) && list.waiting
	return [
		Panel(h, { className: `overflow-hidden ${refreshingClass(isRefetching)}` })
			.attr("aria-busy", isRefetching ? "true" : "false")
			.children(BudgetsTable(h, v, budgets)),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Spend follows the cost sync, about once a day, and periods are calendar periods in UTC. A budget's incidents are in Alerts.",
		),
	]
}

const DeleteDialog = (h: H, model: BudgetsModel, list: Queries["list"]) => {
	const budget = budgetById(list, model.confirmDeleteId)
	return ConfirmDialog(h, {
		id: DELETE_DIALOG_ID,
		open: model.confirmDeleteId !== null,
		onClose: Msg.ClosedDeleteDialog(),
		// Quoted: a budget called "All cloud spend" would read as an order to delete all of it.
		title: budget === undefined ? "Delete this budget?" : `Delete "${budget.name}"?`,
		description:
			"It stops measuring this spend, and the incidents it opened are deleted with it. This cannot be undone.",
		confirmLabel: "Delete budget",
		isPending: model.deletingId !== null,
		onConfirm: Msg.ClickedConfirmDelete(),
	})
}

/** The page's init, update, subscriptions and view; tests make it again over a seeded Model. */
export const budgetsImpl: Parameters<typeof BudgetsDef.make>[0] = {
	init: ($) => $.set(ENTRY_MODEL),
	update: budgetsUpdate,
	subscriptions: () => [reportBreadcrumbs(BUDGETS_BREADCRUMBS)],
	view: (h, model) => {
		const props = h.props
		const list = h.queries.list
		const v: BudgetsView = {
			grants: grantsOf(props, h.queries.grants),
			isGrantsRead: isGrantsReadOf(props, h.queries.grants),
			togglingIds: model.togglingIds,
			deletingId: model.deletingId,
			sources: valueOf(h.queries.sources) ?? [],
		}
		return DashboardPage(
			h,
			{
				title: "Budgets",
				description: DESCRIPTION,
				// With none yet, the on-ramp in the body offers the first one.
				actions:
					showsActions(v) && (budgetsOf(list) ?? []).length > 0 ? NewBudgetButton(h, v) : undefined,
			},
			[
				VStack(h, { gap: "6", className: "shrink-0" }).children(
					BetaNotice(h),
					VStack(h, { gap: "3" }).children(ListBody(h, v, list)),
				),
				DeleteDialog(h, model, list),
			],
		)
	},
}

export const BudgetsPageNoDeps = BudgetsDef.make(budgetsImpl)

export const BudgetsPage = BudgetsPageNoDeps.pipe(
	Component.provide([
		ListCostBudgets.layer,
		ReadCostSources.layer,
		ReadSessionGrants.layer,
		RefreshCostBudgets.layer,
		SaveBudgetEnabled.layer,
		DeleteCostBudget.layer,
		...appRequestsLayer,
	]),
)
