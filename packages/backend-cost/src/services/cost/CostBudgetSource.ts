import * as PG from "@maple-dev/effect-orm/postgres"
import { CostSources } from "@maple/db/tables"
import {
	type CostBudgetProgress,
	costBudgetPeriodWindow,
	costBudgetProgress,
} from "@maple/domain/cost-budget"
import { CloudCostPersistenceError, type OrgId, type TenantContext } from "@maple/domain/http"
import { Queries } from "@maple/query-engine/registry"
import { Number as Num, Array as Arr, DateTime, Effect, Layer } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { makeQueryRunners } from "@maple/backend-core/queries/query-runner"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { filtersByService, serviceLinkRulesQuery } from "./CostServiceLinksService"
import { utcToday } from "./sync-plan"

import {
	CostBudgetSource,
	type CostBudgetProgressError,
	type CostBudgetSourceApi,
	type MeasuredCostBudget,
} from "@maple/backend-alerting/cost-budget-port"

export { CostBudgetSource, type CostBudgetSourceApi }

const toPersistenceError = makePersistenceErrorMapper(CloudCostPersistenceError, "Cost sources read failed")

/** Budgets read at once; each is one small query over `cost_daily`. */
const PROGRESS_CONCURRENCY = 5

/**
 * What a budget has spent, for the alert evaluator and the budgets API: only the database and
 * the warehouse.
 */
export const makeCostBudgetSource = Effect.gen(function* () {
	const database = yield* Database
	const warehouse = yield* WarehouseQueryService
	const queryEngine = yield* QueryEngineService
	const dbExecute = makeDbExecute(database, "CostBudgetSource", toPersistenceError)
	const { runQuery } = makeQueryRunners({ warehouse, queryEngine })

	/** The org's connected sources: a disconnected one keeps its rows, so every read names them. */
	const sourcesOf = (orgId: OrgId) =>
		dbExecute((db) =>
			db.run(
				PG.from(CostSources)
					.select("id", "updatedAt")
					.where(($) => [$.orgId.eq(orgId)]),
			),
		)

	const progress = Effect.fn("CostBudgetSource.progress")(function* <Budget extends MeasuredCostBudget>(
		tenant: TenantContext,
		budgets: ReadonlyArray<Budget>,
		nowMs: number,
	): Effect.fn.Return<ReadonlyArray<readonly [Budget, CostBudgetProgress]>, CostBudgetProgressError> {
		yield* Effect.annotateCurrentSpan({
			orgId: tenant.orgId,
			"maple.cost.budgets": budgets.length,
		})
		if (budgets.length === 0) return []
		const sources = yield* sourcesOf(tenant.orgId)
		// No source, no spend: the budget stands at zero without a read.
		if (sources.length === 0) {
			return Arr.map(budgets, (budget) => [budget, costBudgetProgress(budget, nowMs, [])] as const)
		}
		const sourceIds = Arr.map(sources, (source) => source.id)
		// A budget on a service counts the cost its links resolve to it.
		const serviceLinks = Arr.some(budgets, (budget) => filtersByService(budget.filters))
			? yield* dbExecute((db) => db.run(serviceLinkRulesQuery(tenant.orgId)))
			: []
		const written = Arr.reduce(sources, 0, (latest, source) =>
			Num.ReducerMax.combine(latest, source.updatedAt),
		)
		const today = utcToday(nowMs)
		return yield* Effect.forEach(
			budgets,
			(budget) =>
				runQuery(Queries.costTimeseries, tenant, {
					startTime: `${costBudgetPeriodWindow(budget.period, nowMs).startDay} 00:00:00`,
					endTime: `${today} 00:00:00`,
					metric: budget.metric,
					filters: budget.filters,
					currency: budget.currency,
					sourceIds,
					...(filtersByService(budget.filters) ? { serviceLinks } : undefined),
					written,
				}).pipe(
					Effect.map(
						(rows) =>
							[
								budget,
								costBudgetProgress(
									budget,
									nowMs,
									Arr.map(rows, (row) => ({
										day: DateTime.formatIsoDateUtc(row.date),
										cost: row.cost,
									})),
								),
							] as const,
					),
				),
			{ concurrency: PROGRESS_CONCURRENCY },
		)
	})

	return { progress } satisfies CostBudgetSourceApi
})

export const CostBudgetSourceLive = Layer.effect(CostBudgetSource, makeCostBudgetSource).pipe(
	Layer.provide(Layer.mergeAll(WarehouseQueryService.layer, QueryEngineService.layer)),
)
