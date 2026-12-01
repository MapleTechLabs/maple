// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Warehouse reads for native pages. A `@maple/web-data/warehouse/*` query function already compiles
 * its request and joins the app's one execute-batch window (`WarehouseExecutor`, in `Resources`), so
 * a native query only types its failure as the `LoadFailure` every page shows.
 */
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"

/** A warehouse query function's result, its failure a `LoadFailure`; pass it as `cachedRead`'s `load`. */
export const warehouseRead = <A, E, R extends WarehouseServices>(
	query: Effect.Effect<A, E, R>,
): Effect.Effect<A, LoadFailure, R> => Effect.mapError(query, toLoadFailure)
