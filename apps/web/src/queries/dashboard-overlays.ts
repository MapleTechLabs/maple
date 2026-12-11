// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What a dashboard timeseries tile draws over its plot: the deploys of the one service it is
// scoped to, and the exemplars behind its metric line.
import { MetricExemplarRow } from "@maple/domain/http"
import { MetricsQueryDraftSchema } from "@maple/query-model"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getMetricExemplars } from "@maple/web-data/warehouse/metric-detail"
import { getReleases } from "@maple/web-data/warehouse/releases"
import { Array as Arr, Effect, Schema } from "effect"
import { Query } from "effect/ui"
import { warehouseRead } from "./warehouse"

/** One commit of the service and the first moment the window saw it serve. */
export const TileDeploy = Schema.Struct({
	commitSha: Schema.String,
	/** ISO 8601. */
	firstSeen: Schema.String,
	spanCount: Schema.Number,
	errorCount: Schema.Number,
})
export type TileDeploy = typeof TileDeploy.Type

export const TileDeploysArgs = Schema.Struct({
	orgId: Schema.String,
	serviceName: Schema.String,
	/** The environments the tile's queries pin; empty reads every environment. */
	environments: Schema.Array(Schema.String),
	startTime: Schema.String,
	endTime: Schema.String,
	/** The board's reload count: an explicit Reload reads the same window again. */
	generation: Schema.Number,
})
export type TileDeploysArgs = typeof TileDeploysArgs.Type

/** The commits one service served in the window. Tiles on the same service and window share the read. */
export class ReadTileDeploys extends Query.Service<ReadTileDeploys>()("maple/ReadTileDeploys", {
	args: TileDeploysArgs,
	success: Schema.Array(TileDeploy),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ serviceName, environments, startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getReleases({
					data: {
						startTime,
						endTime,
						services: [serviceName],
						...(environments.length === 0 ? undefined : { environments }),
					},
				}),
				(result) =>
					Arr.map(result.releases, (release) => ({
						commitSha: release.commitSha,
						firstSeen: release.firstSeen,
						spanCount: release.spanCount,
						errorCount: release.errorCount,
					})),
			),
		),
	)
}

export const TileExemplarsArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	query: MetricsQueryDraftSchema,
	/** The tile's width in points: the exemplars fall in the buckets the tile draws. */
	maxDataPoints: Schema.optionalKey(Schema.Number),
	/** The board's reload count, as on the deploys. */
	generation: Schema.Number,
})
export type TileExemplarsArgs = typeof TileExemplarsArgs.Type

/** The traces behind a metric tile's line, highest per time bucket. */
export class ReadTileExemplars extends Query.Service<ReadTileExemplars>()("maple/ReadTileExemplars", {
	args: TileExemplarsArgs,
	success: Schema.Array(MetricExemplarRow),
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ orgId: _orgId, generation: _generation, ...data }) =>
		warehouseRead(getMetricExemplars({ data })),
	)
}
