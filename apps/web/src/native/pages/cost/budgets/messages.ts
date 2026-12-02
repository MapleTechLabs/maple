// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Budgets page's messages, and the writes that answer with them. */
import { AlertRuleId, CostBudgetListResponse } from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Schema } from "effect"
import { deleteBudget, updateBudget } from "../../../../page/cost/kit/budget-api"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { ListCostBudgets } from "../../../queries/cost"

export const BudgetsMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedEdit: { id: AlertRuleId },
	ToggledBudget: { id: AlertRuleId },
	/** The list with the saved budget in it, its standing kept from the row it replaced. */
	SucceededToggle: { id: AlertRuleId, enabled: Schema.Boolean, list: CostBudgetListResponse },
	FailedToggle: { id: AlertRuleId, failure: LoadFailure },
	ClickedDelete: { id: AlertRuleId },
	ClosedDeleteDialog: {},
	ClickedConfirmDelete: {},
	/** The list without the deleted budget. */
	SucceededDelete: { id: AlertRuleId, list: CostBudgetListResponse },
	FailedDelete: { id: AlertRuleId, failure: LoadFailure },
})
export type BudgetsMessage = typeof BudgetsMessage.Type
const Msg = BudgetsMessage

/**
 * Turns one budget's alerts on or off. The answer is the budget as stored, written into the list the
 * page drew (`list`): what the API answered, never a guess.
 */
export class SaveBudgetEnabled extends Command.Service<SaveBudgetEnabled>()("cost/SaveBudgetEnabled", {
	args: { orgId: Schema.String, id: AlertRuleId, enabled: Schema.Boolean, list: CostBudgetListResponse },
	success: BudgetsMessage,
	writes: (success, { orgId }) =>
		success._tag === "SucceededToggle" ? [ListCostBudgets.set({ orgId }, success.list)] : [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ id, enabled, list }) =>
					updateBudget(id, { enabled }).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: (saved) =>
								Msg.SucceededToggle({
									id,
									enabled: saved.enabled,
									list: {
										budgets: Arr.map(list.budgets, (row) =>
											row.id === saved.id ? { ...saved, progress: row.progress } : row,
										),
									},
								}),
							onFailure: (error) => Msg.FailedToggle({ id, failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}

/** Deletes the budget's rule, and its incidents with it; the list drops its row. */
export class DeleteCostBudget extends Command.Service<DeleteCostBudget>()("cost/DeleteBudget", {
	args: { orgId: Schema.String, id: AlertRuleId, list: CostBudgetListResponse },
	success: BudgetsMessage,
	writes: (success, { orgId }) =>
		success._tag === "SucceededDelete" ? [ListCostBudgets.set({ orgId }, success.list)] : [],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ id, list }) =>
					deleteBudget(id).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: (deleted) =>
								Msg.SucceededDelete({
									id,
									list: {
										budgets: Arr.filter(list.budgets, (row) => row.id !== deleted.id),
									},
								}),
							onFailure: (error) => Msg.FailedDelete({ id, failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}
