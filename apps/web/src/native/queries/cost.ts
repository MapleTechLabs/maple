// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Cloud cost reads shared by the cost pages: the org's budgets and its cost sources. */
import { CostBudgetListResponse, CostSourceSummary } from "@maple/domain/http"
import { Command, Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { listBudgets, readCostSources } from "../../page/cost/kit/budget-api"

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
