import { Layer } from "effect"
import { FetchHttpClient } from "effect/http"
import { LogSourceLocal } from "../data/log-source"
import { TraceSourceLocal } from "../data/trace-source"

/**
 * What the pages read through: the HTTP client every `/local/*` read runs on, and the trace
 * and log views' sources over it.
 */
export const ResourcesLive = Layer.mergeAll(TraceSourceLocal, LogSourceLocal).pipe(
	Layer.provideMerge(FetchHttpClient.layer),
)
export type Resources = Layer.Success<typeof ResourcesLive>
