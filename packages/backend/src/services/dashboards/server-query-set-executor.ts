/**
 * The API's `QuerySetExecutor` — the server-side twin of the browser's.
 *
 * The browser satisfies the same port with an HTTP call that a per-tick batcher
 * coalesces into one `POST /execute-batch`; here there is no transport to
 * cross, so it goes straight to `QueryEngineService.execute` — the identical
 * call the batch handler makes on the far side of that HTTP hop.
 *
 * Having both hosts drive the *same* runners (`runTimeseriesQuerySet` and
 * friends) is what keeps a shared dashboard's numbers equal to the signed-in
 * dashboard's. A second server-side implementation of "query set to rows" would
 * be a second set of bucketing, formula and comparison-window decisions to keep
 * in step, and they would drift.
 */
import { floor } from "@maple/math"
import { QUERY_ENGINE_BATCH_MAX, QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import type { QuerySetExecutor } from "@maple/query-engine/query-set"
import { Number as Num, Effect, Semaphore } from "effect"
import type { QueryEngineServiceApi } from "@maple/backend/services/warehouse/QueryEngineService"
import type { TenantContext } from "@maple/domain/http"

/**
 * Per-request server-side concurrency ceiling, equal to `QE_BATCH_CONCURRENCY` /
 * `QUERY_ENGINE_BATCH_MAX` (4) so `runQuerySet`'s unbounded fan-out stays inside
 * Cloudflare's 6-connection limit without restricting browser per-tick batching.
 */
export const QE_BATCH_CONCURRENCY = QUERY_ENGINE_BATCH_MAX

export const makeServerQuerySetExecutor = (
	tenant: TenantContext,
	queryEngine: QueryEngineServiceApi,
	concurrency: number = QE_BATCH_CONCURRENCY,
): QuerySetExecutor<unknown> => {
	const semaphore = Semaphore.makeUnsafe(Num.ReducerMax.combine(1, floor(concurrency)))
	return {
		execute: (request) =>
			semaphore.withPermits(1)(
				queryEngine
					.execute(
						tenant,
						new QueryEngineExecuteRequest({
							startTime: request.startTime,
							endTime: request.endTime,
							query: request.query,
						}),
					)
					.pipe(Effect.map((response) => response.result)),
			),
		// The failure's own message. `displayError` is a web concern — the runner
		// only needs a string for the per-query card, and on this side the tagged
		// error already carries a useful one.
		describeError: (error) => (error instanceof Error ? error.message : "Query failed"),
	}
}
