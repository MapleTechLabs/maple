// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Cloudflare infra pages' reads: the warehouse usage the ingest phase reads, and the zones,
 * their request series, the Workers and the platform resources. The connection is `CloudflareStatus`
 * (`integrations.ts`). Reload invalidates `CloudflareInfraTag`; the ingest poll invalidates the
 * status and the usage, so the status reads past its shared cache.
 */
import { Command, Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getCloudflarePlatformResources,
	getCloudflareWorkerDetail,
	getCloudflareWorkers,
	getCloudflareZones,
	getCloudflareZoneTimeseries,
} from "@maple/web-data/warehouse/cloudflare-infra"
import { getReleases } from "@maple/web-data/warehouse/releases"
import { Array as Arr, Effect, Schema } from "effect"
import {
	PlatformResources,
	Release,
	Usage,
	WorkerDetail,
	WorkerRow,
	ZoneBucket,
	ZoneRow,
} from "../../page/infra-integrations/cloudflare/data"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { IntegrationStatusTag } from "./integrations"
import { warehouseRead } from "./warehouse"

/** Every Cloudflare metric read; Reload invalidates it. */
export const CloudflareInfraTag = Query.Tag("infra/cloudflare")
/** The warehouse usage the ingest phase reads. */
export const CloudflareUsageTag = Query.Tag("infra/cloudflare/usage")

/** Reload: every Cloudflare metric read refetches (the window re-resolves on its own). */
export class RefreshCloudflareInfra extends Command.Service<RefreshCloudflareInfra>()(
	"infra/cloudflare/Refresh",
	{ invalidates: () => [CloudflareInfraTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The ingest poll and the status card's Try again: the connection and its usage read again. */
export class RefreshCloudflareIngest extends Command.Service<RefreshCloudflareIngest>()(
	"infra/cloudflare/RefreshIngest",
	{ invalidates: () => [IntegrationStatusTag, CloudflareUsageTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadCloudflareUsage extends Query.Service<ReadCloudflareUsage>()("maple/ReadCloudflareUsage", {
	args: { orgId: Schema.String },
	success: Usage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [CloudflareUsageTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () => Effect.mapError(client.integrations.cloudflareUsage(), toLoadFailure)
		}),
	)
}

const WindowArgs = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

const READ = { error: LoadFailure, staleTime: "30 seconds", tags: [CloudflareInfraTag] } as const

export class ReadCloudflareZones extends Query.Service<ReadCloudflareZones>()("maple/ReadCloudflareZones", {
	...READ,
	args: WindowArgs,
	success: Schema.Array(ZoneRow),
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getCloudflareZones({ data: { startTime, endTime } }),
				(response): ReadonlyArray<ZoneRow> => response.zones,
			),
		),
	)
}

export class ReadCloudflareZoneSeries extends Query.Service<ReadCloudflareZoneSeries>()(
	"maple/ReadCloudflareZoneSeries",
	{ ...READ, args: { ...WindowArgs, bucketSeconds: Schema.Number }, success: Schema.Array(ZoneBucket) },
) {
	static readonly layer = this.toLayer(({ startTime, endTime, bucketSeconds }) =>
		warehouseRead(
			Effect.map(
				getCloudflareZoneTimeseries({ data: { startTime, endTime, bucketSeconds } }),
				(response): ReadonlyArray<ZoneBucket> => response.buckets,
			),
		),
	)
}

export class ReadCloudflareWorkers extends Query.Service<ReadCloudflareWorkers>()(
	"maple/ReadCloudflareWorkers",
	{ ...READ, args: WindowArgs, success: Schema.Array(WorkerRow) },
) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getCloudflareWorkers({ data: { startTime, endTime } }),
				(response): ReadonlyArray<WorkerRow> => response.workers,
			),
		),
	)
}

export class ReadCloudflarePlatform extends Query.Service<ReadCloudflarePlatform>()(
	"maple/ReadCloudflarePlatform",
	{ ...READ, args: WindowArgs, success: PlatformResources },
) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(
				getCloudflarePlatformResources({ data: { startTime, endTime } }),
				(response): PlatformResources => response,
			),
		),
	)
}

/** One Worker's outcomes, latencies and Durable Object calls; Try again retries it alone. */
export const CloudflareDetailTag = Query.Tag("infra/cloudflare/detail")

export class RetryCloudflareDetail extends Command.Service<RetryCloudflareDetail>()(
	"infra/cloudflare/RetryDetail",
	{ invalidates: () => [CloudflareDetailTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadCloudflareWorkerDetail extends Query.Service<ReadCloudflareWorkerDetail>()(
	"maple/ReadCloudflareWorkerDetail",
	{
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [CloudflareInfraTag, CloudflareDetailTag],
		args: {
			...WindowArgs,
			serviceName: Schema.String,
			bucketSeconds: Schema.Number,
			accountId: Schema.optional(Schema.String),
		},
		success: WorkerDetail,
	},
) {
	static readonly layer = this.toLayer(({ serviceName, startTime, endTime, bucketSeconds, accountId }) =>
		warehouseRead(
			Effect.map(
				getCloudflareWorkerDetail({
					data: { serviceName, startTime, endTime, bucketSeconds, accountId },
				}),
				(detail): WorkerDetail => detail,
			),
		),
	)
}

/** The versions a service's spans carry in the window: the deploy markers and the traced counts. */
export class ReadCloudflareReleases extends Query.Service<ReadCloudflareReleases>()(
	"maple/ReadCloudflareReleases",
	{
		...READ,
		args: { ...WindowArgs, services: Schema.Array(Schema.String) },
		success: Schema.Array(Release),
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, services }) =>
		warehouseRead(
			Effect.map(getReleases({ data: { startTime, endTime, services: [...services] } }), (result) =>
				Arr.map(result.releases, (release): Release => ({
					serviceName: release.serviceName,
					commitSha: release.commitSha,
					firstSeen: release.firstSeen,
					spanCount: release.spanCount,
					errorCount: release.errorCount,
				})),
			),
		),
	)
}
