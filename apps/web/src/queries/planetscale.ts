/**
 * The PlanetScale pages' warehouse reads: each database's stats in a window. The status and the
 * inventory are `PlanetscaleStatus` and `PlanetscaleDatabases` (`./integrations`), shared with the hub.
 */
import { Command, Query } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	getPlanetScaleEvents,
	getPlanetScaleInfraTimeseries,
	getPlanetScaleQueryInsights,
} from "@maple/web-data/warehouse/planetscale-infra"
import { getPlanetScaleBranchStats, getServiceMapPlanetScale } from "@maple/web-data/warehouse/service-map"
import { Effect, Schema } from "effect"
import {
	BranchStat,
	DatabaseStat,
	EpochWindowInput,
	EventEntry,
	QueryInsights,
	TimeseriesInput,
	TimeseriesRow,
} from "../pages/infra-integrations/model/planetscale/data"
import { IntegrationStatusTag } from "./integrations"
import { warehouseRead, WindowFields } from "./warehouse"

export const PlanetscaleStatsTag = Query.Tag("planetscale/stats")
export const PlanetscaleBranchStatsTag = Query.Tag("planetscale/branch-stats")
export const PlanetscaleTimeseriesTag = Query.Tag("planetscale/timeseries")
export const PlanetscaleEventsTag = Query.Tag("planetscale/events")
export const PlanetscaleInsightsTag = Query.Tag("planetscale/insights")

/** The stats' Try again, and Reload: the window's stats read again. */
export class RefreshPlanetscaleStats extends Command.Service<RefreshPlanetscaleStats>()(
	"planetscale/RefreshStats",
	{ invalidates: () => [PlanetscaleStatsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the connection and its inventory: both read again. */
export class RefreshPlanetscaleStatus extends Command.Service<RefreshPlanetscaleStatus>()(
	"planetscale/RefreshStatus",
	{ invalidates: () => [IntegrationStatusTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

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

/** The database page's charts Try again: its series alone. */
export class RetryPlanetscaleTimeseries extends Command.Service<RetryPlanetscaleTimeseries>()(
	"planetscale/RetryTimeseries",
	{ invalidates: () => [PlanetscaleTimeseriesTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The branch table's Try again: the branch stats and the reads scoped by the branch they resolve. */
export class RetryPlanetscaleBranchStats extends Command.Service<RetryPlanetscaleBranchStats>()(
	"planetscale/RetryBranchStats",
	{
		invalidates: () => [
			PlanetscaleBranchStatsTag,
			PlanetscaleTimeseriesTag,
			PlanetscaleEventsTag,
			PlanetscaleInsightsTag,
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Reload on the database page: every windowed read again. */
export class RefreshPlanetscaleDatabase extends Command.Service<RefreshPlanetscaleDatabase>()(
	"planetscale/RefreshDatabase",
	{
		invalidates: () => [
			PlanetscaleBranchStatsTag,
			PlanetscaleTimeseriesTag,
			PlanetscaleEventsTag,
			PlanetscaleInsightsTag,
		],
	},
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Each branch's stats over the window, for the branch table and the branch candidates. */
export class ListPlanetscaleBranchStats extends Query.Service<ListPlanetscaleBranchStats>()(
	"maple/ListPlanetscaleBranchStats",
	{
		args: { ...WindowFields, database: Schema.String },
		success: Schema.Array(BranchStat),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [PlanetscaleBranchStatsTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, database }) =>
		warehouseRead(
			Effect.map(
				getPlanetScaleBranchStats({ data: { startTime, endTime, database } }),
				(response) => response.branches,
			),
		),
	)
}

/** The database's (or one branch's) bucketed gauges. */
export class ReadPlanetscaleTimeseries extends Query.Service<ReadPlanetscaleTimeseries>()(
	"maple/ReadPlanetscaleTimeseries",
	{
		args: { orgId: Schema.String, input: TimeseriesInput },
		success: Schema.Array(TimeseriesRow),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [PlanetscaleTimeseriesTag],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(getPlanetScaleInfraTimeseries({ data: { ...input } }), (response) => response.buckets),
		),
	)
}

/** Deploy requests and branch events in the window (epoch bounds read in the browser's zone). */
export class ListPlanetscaleEvents extends Query.Service<ListPlanetscaleEvents>()(
	"maple/ListPlanetscaleEvents",
	{
		args: { orgId: Schema.String, input: EpochWindowInput },
		success: Schema.Array(EventEntry),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [PlanetscaleEventsTag],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(
			Effect.map(getPlanetScaleEvents({ data: { ...input } }), (response) => response.events),
		),
	)
}

/** The resolved branch's busiest statements, from PlanetScale Query Insights. */
export class ReadPlanetscaleQueryInsights extends Query.Service<ReadPlanetscaleQueryInsights>()(
	"maple/ReadPlanetscaleQueryInsights",
	{
		args: { orgId: Schema.String, input: EpochWindowInput },
		success: QueryInsights,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [PlanetscaleInsightsTag],
	},
) {
	static readonly layer = this.toLayer(({ input }) =>
		warehouseRead(getPlanetScaleQueryInsights({ data: { ...input } })),
	)
}
