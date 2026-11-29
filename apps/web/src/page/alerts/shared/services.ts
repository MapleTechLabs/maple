import { getTracesFacets } from "@maple/web-data/warehouse/traces"
import { Array as Arr, Effect } from "effect"
import { currentWindow } from "../../../data/time-range"

/** The services traced in the last day, from the traces facets; fails when the read does. */
export const readRecentServiceNames = currentWindow({ preset: "24h", snap: true }).pipe(
	Effect.flatMap((window) => getTracesFacets({ data: window })),
	Effect.map((response) => Arr.map(response.data.services, (row) => row.name)),
)

/** The services traced in the last day; empty when the read fails. */
export const recentServiceNames = readRecentServiceNames.pipe(
	Effect.orElseSucceed((): ReadonlyArray<string> => []),
)
