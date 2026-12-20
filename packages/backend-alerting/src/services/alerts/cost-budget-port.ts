import type { CostBudgetProgress, StoredCostBudget } from "@maple/domain/cost-budget"
import type { CloudCostPersistenceError, TenantContext } from "@maple/domain/http"
import type { QueryEngineDirectError } from "@maple/query-engine/runtime"
import { Context, type Effect } from "effect"

export type CostBudgetProgressError = CloudCostPersistenceError | QueryEngineDirectError

/** What a read of a budget's spend needs of it. */
export type MeasuredCostBudget = Pick<
	StoredCostBudget,
	"amount" | "currency" | "period" | "metric" | "filters"
>

export interface CostBudgetSourceApi {
	/** Where each budget stands in the period `nowMs` is in, in the order given. */
	readonly progress: <Budget extends MeasuredCostBudget>(
		tenant: TenantContext,
		budgets: ReadonlyArray<Budget>,
		nowMs: number,
	) => Effect.Effect<ReadonlyArray<readonly [Budget, CostBudgetProgress]>, CostBudgetProgressError>
}

/**
 * Port for reading a cost budget's current-period spend. Defined in alerting so alert evaluation
 * stays below `services/cost`; implemented by `CostBudgetSource` in `services/cost`.
 */
export class CostBudgetSource extends Context.Service<CostBudgetSource, CostBudgetSourceApi>()(
	"@maple/backend/services/cost/CostBudgetSource",
) {}
