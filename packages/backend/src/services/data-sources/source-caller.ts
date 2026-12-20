import type { QueryContext } from "@maple/data-sources"
import { DataSourceRateLimitedError, type ExternalDataSourceId } from "@maple/domain/data-sources"
import { Clock, type Context, Effect, MutableHashMap, Number as Num, Option, Schema } from "effect"
import { HttpClient } from "effect/http"
import type { BudgetedSource, DataSourceCallBudget } from "./DataSourceDrivers"

/** Maximum upstream `Retry-After` cooldown honored per source (5 minutes). */
export const MAX_COOLDOWN_SECONDS = 300

/** One cooldown map per service instance, shared by probes, catalog refreshes and queries. */
export const makeSourceCaller = (
	httpClient: HttpClient.HttpClient,
	budget: Context.Service.Shape<typeof DataSourceCallBudget>,
) => {
	const cooldowns = MutableHashMap.empty<ExternalDataSourceId, number>()
	const deadline = (id: ExternalDataSourceId) =>
		Option.getOrElse(MutableHashMap.get(cooldowns, id), () => 0)

	const call = <A, E>(
		{ id, config }: BudgetedSource,
		run: (context: QueryContext) => Effect.Effect<A, E, HttpClient.HttpClient>,
	) =>
		run({
			spend: (calls) =>
				Effect.flatMap(Clock.currentTimeMillis, (now) => {
					const until = deadline(id)
					if (until > now)
						return Effect.fail(
							new DataSourceRateLimitedError({
								message:
									"The source asked Maple to slow down; waiting for its Retry-After before calling again.",
								retryAfterSeconds: Math.ceil(
									Num.divideUnsafe(Num.subtract(until, now), 1000),
								),
								limitedBy: "maple",
							}),
						)
					if (until !== 0) MutableHashMap.remove(cooldowns, id)
					return budget.spend({ id, config }, calls)
				}),
		}).pipe(
			Effect.provideService(HttpClient.HttpClient, httpClient),
			Effect.tapError((error) => {
				// A local refusal never extends the wait. Concurrent upstream responses
				// must honor the longest outstanding Retry-After, regardless of arrival order.
				if (!Schema.is(DataSourceRateLimitedError)(error) || error.limitedBy === "maple")
					return Effect.void
				const rawSeconds = error.retryAfterSeconds
				if (rawSeconds === undefined || !Number.isFinite(rawSeconds) || rawSeconds <= 0)
					return Effect.void
				const seconds = Num.ReducerMin.combine(rawSeconds, MAX_COOLDOWN_SECONDS)
				return Effect.map(Clock.currentTimeMillis, (now) => {
					const until = Num.sum(now, Num.multiply(seconds, 1000))
					if (until > deadline(id)) MutableHashMap.set(cooldowns, id, until)
				})
			}),
		)

	const clearCooldown = (id: ExternalDataSourceId): void => {
		MutableHashMap.remove(cooldowns, id)
	}

	return Object.assign(call, { clearCooldown })
}
