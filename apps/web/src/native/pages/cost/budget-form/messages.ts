// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The budget editor's messages, and the save that answers with them. */
import { CostDimension } from "@maple/domain/cost"
import { CostBudgetBasis, CostBudgetPeriod } from "@maple/domain/cost-budget"
import {
	AlertDestinationId,
	AlertRuleId,
	AlertSeverity,
	CostBudget,
	CostBudgetCreateRequest,
} from "@maple/domain/http"
import { Command, UiSchema } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { TextField } from "../../../../page/cost/budget-form/form"
import { createBudget, updateBudget } from "../../../../page/cost/kit/budget-api"
import { MapleInternalApiClient } from "../../../../platform/api-clients"
import { GetCostBudget, ListCostBudgets } from "../../../queries/cost"

export const BudgetFormMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	ClickedRetryOptions: {},
	ChangedText: { field: TextField, value: Schema.String },
	PickedCurrency: { currency: Schema.String },
	PickedPeriod: { period: CostBudgetPeriod },
	RemovedScope: { dimension: CostDimension, value: Schema.String },
	/** The "Add filter" menu picked a `dimension:value`. */
	PickedScope: { value: Schema.String },
	ToggledAlert: { severity: AlertSeverity },
	ChangedPercent: { severity: AlertSeverity, value: Schema.String },
	PickedBasis: { severity: AlertSeverity, basis: CostBudgetBasis },
	RemovedDestination: { severity: AlertSeverity, id: AlertDestinationId },
	/** An alert's "Add destination" menu picked one. */
	PickedDestination: { severity: AlertSeverity, id: Schema.String },
	ToggledEnabled: {},
	ClickedSave: {},
	SucceededSave: { budget: CostBudget },
	FailedSave: { failure: LoadFailure },
})
export type BudgetFormMessage = typeof BudgetFormMessage.Type

/** Creates the budget, or replaces the edited one's fields; the answer is what was stored. */
export class SaveCostBudget extends Command.Service<SaveCostBudget>()("cost/SaveBudget", {
	args: { editingId: Schema.NullOr(AlertRuleId), payload: CostBudgetCreateRequest },
	success: BudgetFormMessage,
	// The list and the budget are read again on arrival.
	invalidates: () => [ListCostBudgets, GetCostBudget],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.service(MapleInternalApiClient),
			(client) =>
				({ editingId, payload }) =>
					(editingId === null ? createBudget(payload) : updateBudget(editingId, payload)).pipe(
						Effect.provideService(MapleInternalApiClient, client),
						Effect.match({
							onSuccess: (budget) => BudgetFormMessage.SucceededSave({ budget }),
							onFailure: (error) =>
								BudgetFormMessage.FailedSave({ failure: toLoadFailure(error) }),
						}),
					),
		),
	)
}
