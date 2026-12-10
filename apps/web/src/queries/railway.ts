// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Railway pages' warehouse reads: the services in a window and one service's buckets. The
 * integration status is `RailwayStatus` (`./integrations`), shared with the hub.
 */
import { Command, Query } from "effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getRailwayServices, getRailwayServiceTimeseries } from "@maple/web-data/warehouse/railway-infra"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { Array as Arr, Effect, Schema } from "effect"
import { TracedService } from "../pages/infra-integrations/model/kit/traced"
import { RailwayServiceRow, RailwayServiceTimeseriesRow } from "../pages/infra-integrations/model/railway/model"
import { IntegrationStatusTag } from "./integrations"
import { warehouseRead } from "./warehouse"

/** Every Railway warehouse read; Try again and Reload invalidate it. */
export const RailwayTag = Query.Tag("railway")

/** Try again and Reload on the metrics: every Railway read refetches (a custom range keeps its window). */
export class RefreshRailway extends Command.Service<RefreshRailway>()("railway/Refresh", {
	invalidates: () => [RailwayTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Try again on the integration status (and the empty page's poll while environments sync). */
export class RefreshRailwayStatus extends Command.Service<RefreshRailwayStatus>()("railway/RefreshStatus", {
	invalidates: () => [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

export class ListRailwayServices extends Query.Service<ListRailwayServices>()("maple/ListRailwayServices", {
	args: WindowFields,
	success: Schema.Array(RailwayServiceRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RailwayTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getRailwayServices({ data: { startTime, endTime } }), (response) => response.services),
		),
	)
}

export class ReadRailwaySeries extends Query.Service<ReadRailwaySeries>()("maple/ReadRailwaySeries", {
	args: {
		...WindowFields,
		environmentId: Schema.String,
		serviceId: Schema.String,
		bucketSeconds: Schema.Number,
	},
	success: Schema.Array(RailwayServiceTimeseriesRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RailwayTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, environmentId, serviceId, bucketSeconds }) =>
		warehouseRead(
			Effect.map(
				getRailwayServiceTimeseries({
					data: { startTime, endTime, environmentId, serviceId, bucketSeconds },
				}),
				(response) => response.buckets,
			),
		),
	)
}

/** The window's traced services: the one named like a resource is its "traced as". */
export class ListTracedServices extends Query.Service<ListTracedServices>()("maple/ListTracedServices", {
	args: WindowFields,
	success: Schema.Array(TracedService),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [RailwayTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getServiceOverview({ data: { startTime, endTime } }), (response) =>
				Arr.map(response.data, (row) => ({
					serviceName: row.serviceName,
					errorRate: row.errorRate,
					throughput: row.throughput,
					p95LatencyMs: row.p95LatencyMs,
				})),
			),
		),
	)
}
