// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Cloud cost reads shared by the cost pages: the org's budgets and its cost sources. */
import { AlertRuleId, CostBudget, CostBudgetListResponse, CostSourceSummary } from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-client/datetime"
import { getCostBreakdown, getCostTotals } from "@maple/web-data/warehouse/cost"
import { Command, Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Clock, Effect, Schema } from "effect"
import { perDimension } from "../pages/cost/shared/derive"
import { getBudget, listBudgets, readCostSources } from "../pages/cost/shared/budget-api"
import { CostFacets } from "../pages/cost/shared/derive"

/** Every budget of the org with where it stands, newest first (the API caps an org at 50). */
export class ListCostBudgets extends Query.Service<ListCostBudgets>()("maple/ListCostBudgets", {
	args: { orgId: Schema.String },
	success: CostBudgetListResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(() => Effect.mapError(listBudgets, toLoadFailure))
}

/** The org's cost sources, which name an account; none when the read fails (an account then reads as its id). */
export class ReadCostSources extends Query.Service<ReadCostSources>()("maple/ReadCostSources", {
	args: { orgId: Schema.String },
	success: Schema.Array(CostSourceSummary),
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(() => readCostSources)
}

/** Reads the budgets again: Try again, and after a saved switch, past any read sent before it. */
export class RefreshCostBudgets extends Command.Service<RefreshCostBudgets>()("cost/RefreshBudgets", {
	invalidates: () => [ListCostBudgets],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** One budget, for its editor. Every member may read it, so it does not wait on the session. */
export class GetCostBudget extends Query.Service<GetCostBudget>()("maple/GetCostBudget", {
	args: { orgId: Schema.String, id: AlertRuleId },
	success: CostBudget,
	error: LoadFailure,
	staleTime: "30 seconds",
}) {
	static readonly layer = this.toLayer(({ id }) => Effect.mapError(getBudget(id), toLoadFailure))
}

/** What the budget editor offers to pick from: the org's billing currencies and each dimension's largest values. */
export const BudgetFormOptions = Schema.Struct({
	/** The currency most of the org's recent cost is in; "" when it has none yet. */
	currency: Schema.String,
	currencies: Schema.Array(Schema.String),
	facets: CostFacets,
	/** The org's cost sources, which name an account by what reads it. */
	sources: Schema.Array(CostSourceSummary),
})
export type BudgetFormOptions = typeof BudgetFormOptions.Type

const DAY_MS = 86_400_000
/** The days the form's choices are drawn from, and how many values of a dimension it offers. */
const OPTIONS_DAYS = 30
const OPTIONS_LIMIT = 12

/**
 * The currencies the org was billed in over the last thirty days, and each dimension's largest
 * values by cost in the main one. The currencies decide what a new budget is created in, so their
 * read is the one that can fail; a dimension that does not answer only leaves its values off the menu.
 */
export class ReadBudgetFormOptions extends Query.Service<ReadBudgetFormOptions>()(
	"maple/ReadBudgetFormOptions",
	{
		args: { orgId: Schema.String },
		success: BudgetFormOptions,
		error: LoadFailure,
		staleTime: "1 minute",
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.gen(function* () {
			const now = yield* Clock.currentTimeMillis
			const window = {
				startTime: formatWarehouseDateTime(Num.subtract(now, Num.multiply(OPTIONS_DAYS, DAY_MS))),
				endTime: formatWarehouseDateTime(now),
			}
			const [totals, sources, facets] = yield* Effect.all(
				[
					getCostTotals({ data: window }),
					readCostSources,
					Effect.all(
						perDimension((groupBy) =>
							getCostBreakdown({
								data: { ...window, groupBy, sortBy: "cost", limit: OPTIONS_LIMIT },
							}).pipe(
								Effect.map((response) => response.rows),
								Effect.orElseSucceed((): BudgetFormOptions["facets"][typeof groupBy] => []),
							),
						),
						{ concurrency: "unbounded" },
					),
				],
				{ concurrency: "unbounded" },
			)
			return { currency: totals.currency, currencies: totals.currencies, facets, sources }
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

/** Reads the edited budget again (Try again). */
export class RefreshCostBudget extends Command.Service<RefreshCostBudget>()("cost/RefreshBudget", {
	invalidates: () => [GetCostBudget],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reads the editor's options again (Try again on its notice). */
export class RefreshBudgetFormOptions extends Command.Service<RefreshBudgetFormOptions>()(
	"cost/RefreshBudgetFormOptions",
	{ invalidates: () => [ReadBudgetFormOptions] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
