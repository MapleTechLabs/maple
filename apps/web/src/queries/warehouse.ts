/**
 * Warehouse reads for native pages. A `@maple/web-data/warehouse/*` query function already compiles
 * its request and joins the app's one execute-batch window (`WarehouseExecutor`, in `Resources`), so
 * a native query only types its failure as the `LoadFailure` every page shows.
 */
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"

/** Standard org + resolved ISO window args shared across warehouse queries. */
export const WindowFields = {
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
} as const

/** Optional string array filter arg shared across infra/kubernetes warehouse queries. */
export const StringList = Schema.optional(Schema.Array(Schema.String))

/** A warehouse query function's result, its failure a `LoadFailure`; pass it as a query's fetcher. */
export const warehouseRead = <A, E, R extends WarehouseServices>(
	query: Effect.Effect<A, E, R>,
): Effect.Effect<A, LoadFailure, R> => Effect.mapError(query, toLoadFailure)
