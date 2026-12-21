import { Effect, Schema } from "effect"
import { QueryBuilderQueryDraftSchema } from "@maple/domain/http"
import {
	runBreakdownQuerySet,
	type BreakdownQuerySetResult,
	type QuerySetNoDataError,
} from "@maple/query-client/query-set"
import {
	decodeInput,
	invalidWarehouseInput,
	querySetFailure,
	type BackendError,
	type WarehouseApiError,
} from "./effect-utils"
import { makeWarehouseExecutor } from "./query-set-executor"

const executor = makeWarehouseExecutor("queryEngine.breakdownQuery")

const dateTimeString = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/u))

const QueryBuilderBreakdownInputSchema = Schema.Struct({
	startTime: dateTimeString,
	endTime: dateTimeString,
	queries: Schema.mutable(Schema.Array(QueryBuilderQueryDraftSchema)),
	/**
	 * Rows to fetch per query when the author set no explicit limit add-on.
	 * A panel that collapses its long tail into an "Other" bucket asks for more
	 * rows than it draws, so that bucket is a real sum rather than absent; one
	 * that plots every row it receives omits this and keeps the warehouse default.
	 */
	defaultLimit: Schema.optional(Schema.Int.check(Schema.isGreaterThan(0))),
})

export type QueryBuilderBreakdownInput = typeof QueryBuilderBreakdownInputSchema.Type

/**
 * An empty window is a normal answer, not a failure.
 *
 * The same reasoning as `getQueryBuilderTimeseries`, which this path was left
 * out of: failing here marked the span `Error` and billed an exception event for
 * a panel the user simply has no data for, and `use-widget-data` already renders
 * an empty envelope as the muted "No data" frame. A populated `details` carries
 * a real per-query failure and stays an error.
 */
const onNoData = (
	error: QuerySetNoDataError,
	causes: ReadonlyArray<WarehouseApiError | BackendError>,
): Effect.Effect<BreakdownQuerySetResult, WarehouseApiError | BackendError> =>
	error.details.length === 0
		? Effect.succeed({ rows: [], diagnostics: [] })
		: querySetFailure("getQueryBuilderBreakdown", error.message, causes)

export function getQueryBuilderBreakdown({ data }: { data: QueryBuilderBreakdownInput }) {
	return getQueryBuilderBreakdownEffect({ data })
}

const getQueryBuilderBreakdownEffect = Effect.fn("QueryEngine.getQueryBuilderBreakdown")(function* ({
	data,
}: {
	data: QueryBuilderBreakdownInput
}) {
	const input = yield* decodeInput(QueryBuilderBreakdownInputSchema, data, "getQueryBuilderBreakdown")

	const queryExecutor = yield* executor
	const outcome = yield* runBreakdownQuerySet(queryExecutor, {
		querySet: { queries: input.queries },
		startTime: input.startTime,
		endTime: input.endTime,
		...(!(input.defaultLimit === undefined) ? { defaultLimit: input.defaultLimit } : undefined),
	}).pipe(
		Effect.catchTags({
			"@maple/query-engine/query-set/QuerySetInputError": (error) =>
				invalidWarehouseInput("getQueryBuilderBreakdown", error.message),
			"@maple/query-engine/query-set/QuerySetNoDataError": (error) =>
				onNoData(error, queryExecutor.recordedFailures()),
		}),
	)

	return { data: [...outcome.rows] }
})
