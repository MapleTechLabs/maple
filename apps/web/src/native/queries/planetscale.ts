// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The PlanetScale pages' warehouse reads: each database's stats in a window. The status and the
 * inventory are `PlanetscaleStatus` and `PlanetscaleDatabases` (`./integrations`), shared with the hub.
 */
import { Command, Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getServiceMapPlanetScale } from "@maple/web-data/warehouse/service-map"
import { Effect, Schema } from "effect"
import { DatabaseStat } from "../../page/infra-integrations/planetscale/data"
import { warehouseRead } from "./warehouse"

export const PlanetscaleStatsTag = Query.Tag("planetscale/stats")

/** The stats' Try again, and Reload: the window's stats read again. */
export class RefreshPlanetscaleStats extends Command.Service<RefreshPlanetscaleStats>()(
	"planetscale/RefreshStats",
	{ invalidates: () => [PlanetscaleStatsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

/** Each database's connections, CPU, memory, storage and replica lag over the window. */
export class ListPlanetscaleStats extends Query.Service<ListPlanetscaleStats>()(
	"maple/ListPlanetscaleStats",
	{
		args: WindowFields,
		success: Schema.Array(DatabaseStat),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [PlanetscaleStatsTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getServiceMapPlanetScale({ data: { startTime, endTime } }),
				(response) => response.databases,
			),
		),
	)
}
