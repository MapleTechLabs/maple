import { Effect } from "effect"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import type { QuerySetExecutor } from "@maple/query-client/query-set"
import { decodeInput, executeQueryEngine, type BackendError, type WarehouseApiError } from "./effect-utils"
import { WarehouseExecutor } from "./warehouse-services"
import { displayError } from "../lib/error-messages"

export type QuerySetExecuteError = WarehouseApiError | BackendError

/**
 * The browser's `QuerySetExecutor`: one `QuerySpec` over one window, via HTTP.
 *
 * `executeQueryEngine` enqueues onto a per-tick batcher that coalesces every
 * request made in the same tick into a single `POST /execute-batch`. That is why
 * the runners fan out at full concurrency instead of bounding themselves — see
 * the note on `runQuerySetWindow`.
 *
 * Takes the operation label rather than hard-coding one: it lands on the span as
 * `query.operation`, and collapsing the three shapes into a single name would
 * make the existing traces harder to read for no gain. The port takes no services, so the
 * app's `WarehouseExecutor` is captured when the executor is made.
 */
export interface TrackedWarehouseExecutor extends QuerySetExecutor<QuerySetExecuteError> {
	/** Typed failures recorded during this executor's runs, so query-set adapters don't lose them. */
	readonly recordedFailures: () => ReadonlyArray<QuerySetExecuteError>
}

export const makeWarehouseExecutor = (
	operation: string,
): Effect.Effect<TrackedWarehouseExecutor, never, WarehouseExecutor> =>
	Effect.map(Effect.context<WarehouseExecutor>(), (context) => {
		const failures: Array<QuerySetExecuteError> = []
		return {
			execute: (request) =>
				Effect.gen(function* () {
					const decoded = yield* decodeInput(
						QueryEngineExecuteRequest,
						{ startTime: request.startTime, endTime: request.endTime, query: request.query },
						`${operation}.request`,
					)
					const response = yield* executeQueryEngine(operation, decoded)
					return response.result
				}).pipe(
					Effect.tapError((error) =>
						Effect.sync(() => {
							failures.push(error)
						}),
					),
					Effect.provide(context),
				),
			describeError: (error) => displayError(error).message,
			recordedFailures: () => failures,
		}
	})
