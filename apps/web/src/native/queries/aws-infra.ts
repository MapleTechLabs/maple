// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The AWS infra pages' reads: the fleet, the shown tab's sparklines, one resource's series, and the
 * traced services. The connections come from `AwsStatus` (`integrations.ts`). Reload invalidates
 * `AwsInfraTag` and the status tag; Try again invalidates only the read it retries.
 */
import { Command, Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	getAwsInfraFleet,
	getAwsInfraSparklines,
	getAwsInfraTimeseries,
} from "@maple/web-data/warehouse/aws-infra"
import { getServiceOverview } from "@maple/web-data/warehouse/services"
import { Array as Arr, Effect, Schema } from "effect"
import {
	BucketPoint,
	FleetRead,
	KindId,
	SparkRead,
} from "../../page/infra-integrations/aws/data"
import { TracedService } from "../../page/infra-integrations/kit/traced"
import { IntegrationStatusTag } from "./integrations"
import { warehouseRead } from "./warehouse"

/** Every AWS metric read; Reload invalidates it. */
export const AwsInfraTag = Query.Tag("infra/aws")
/** The fleet and the traced services: the fleet's failure card retries both. */
export const AwsFleetTag = Query.Tag("infra/aws/fleet")
/** One resource's series: its Try again retries only them. */
export const AwsSeriesTag = Query.Tag("infra/aws/series")

/** Reload: the connections and every metric read refetch. */
export class RefreshAwsInfra extends Command.Service<RefreshAwsInfra>()("infra/aws/Refresh", {
	invalidates: () => [AwsInfraTag, IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The connections' failure card. */
export class RetryAwsStatus extends Command.Service<RetryAwsStatus>()("infra/aws/RetryStatus", {
	invalidates: () => [IntegrationStatusTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The fleet's failure card, and a kind whose read failed. */
export class RetryAwsFleet extends Command.Service<RetryAwsFleet>()("infra/aws/RetryFleet", {
	invalidates: () => [AwsFleetTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** A resource's series card. */
export class RetryAwsSeries extends Command.Service<RetryAwsSeries>()("infra/aws/RetrySeries", {
	invalidates: () => [AwsSeriesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const WindowArgs = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

export class ReadAwsFleet extends Query.Service<ReadAwsFleet>()("maple/ReadAwsFleet", {
	args: WindowArgs,
	success: Schema.Array(FleetRead),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AwsInfraTag, AwsFleetTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getAwsInfraFleet({ data: { startTime, endTime } }),
				(response): ReadonlyArray<FleetRead> => response.kinds,
			),
		),
	)
}

export class ReadAwsSparks extends Query.Service<ReadAwsSparks>()("maple/ReadAwsSparks", {
	args: { ...WindowArgs, bucketSeconds: Schema.Number, kinds: Schema.Array(KindId) },
	success: Schema.Array(SparkRead),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AwsInfraTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, bucketSeconds, kinds }) =>
		warehouseRead(
			Effect.map(
				getAwsInfraSparklines({ data: { startTime, endTime, bucketSeconds, kinds: [...kinds] } }),
				(response): ReadonlyArray<SparkRead> => response.kinds,
			),
		),
	)
}

export class ReadAwsSeries extends Query.Service<ReadAwsSeries>()("maple/ReadAwsSeries", {
	args: {
		...WindowArgs,
		bucketSeconds: Schema.Number,
		kind: KindId,
		keys: Schema.Array(Schema.String),
	},
	success: Schema.Array(BucketPoint),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AwsInfraTag, AwsSeriesTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, bucketSeconds, kind, keys }) =>
		warehouseRead(
			Effect.map(
				getAwsInfraTimeseries({ data: { startTime, endTime, bucketSeconds, kind, keys: [...keys] } }),
				(response): ReadonlyArray<BucketPoint> => response.points,
			),
		),
	)
}

/** The window's traced services, for the "Traced as" column; every integration page reads it. */
export class ReadTracedServices extends Query.Service<ReadTracedServices>()("maple/ReadTracedServices", {
	args: WindowArgs,
	success: Schema.Array(TracedService),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AwsInfraTag, AwsFleetTag],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getServiceOverview({ data: { startTime, endTime } }), (response) =>
				Arr.map(
					response.data,
					(row): TracedService => ({
						serviceName: row.serviceName,
						errorRate: row.errorRate,
						throughput: row.throughput,
						p95LatencyMs: row.p95LatencyMs,
					}),
				),
			),
		),
	)
}
