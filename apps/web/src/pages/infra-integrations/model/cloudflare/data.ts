import {
	CloudflareInfraZoneFacetsResponse,
	CloudflareIntegrationStatus,
	CloudflareUsageResponse,
} from "@maple/domain/http"
import { CLOUDFLARE_BREAKDOWN_DIMENSIONS } from "@maple/web-data/warehouse/cloudflare-infra"
import { Schema } from "effect"

export const Status = CloudflareIntegrationStatus

export type Status = CloudflareIntegrationStatus

export const Usage = CloudflareUsageResponse

export type Usage = CloudflareUsageResponse

export const ZoneRow = Schema.Struct({
	serviceName: Schema.String,
	zoneName: Schema.String,
	requests: Schema.Number,
	errors5xx: Schema.Number,
	errorRate: Schema.Number,
	errors4xx: Schema.Number,
	clientErrorRate: Schema.Number,
	requests2xx: Schema.Number,
	requests3xx: Schema.Number,
	cacheHits: Schema.Number,
	cacheableRequests: Schema.Number,
	cacheHitRate: Schema.NullOr(Schema.Number),
	bytes: Schema.Number,
	visits: Schema.Number,
	ttfbP50Ms: Schema.Number,
	ttfbP95Ms: Schema.Number,
	ttfbP99Ms: Schema.Number,
	originP50Ms: Schema.Number,
	originP95Ms: Schema.Number,
	originP99Ms: Schema.Number,
})

export type ZoneRow = typeof ZoneRow.Type

export const ZoneBucket = Schema.Struct({
	serviceName: Schema.String,
	zoneName: Schema.String,
	bucket: Schema.String,
	requests: Schema.Number,
	errors5xx: Schema.Number,
	cacheHits: Schema.Number,
	bytes: Schema.Number,
	visits: Schema.Number,
})

export type ZoneBucket = typeof ZoneBucket.Type

export const WorkerRow = Schema.Struct({
	serviceName: Schema.String,
	accountId: Schema.String,
	scriptName: Schema.String,
	requests: Schema.Number,
	errors: Schema.Number,
	errorRate: Schema.Number,
	subrequests: Schema.Number,
	cpuP50Ms: Schema.Number,
	cpuP99Ms: Schema.Number,
	durationP50Ms: Schema.Number,
	durationP99Ms: Schema.Number,
})

export type WorkerRow = typeof WorkerRow.Type

export const QueueRow = Schema.Struct({
	serviceName: Schema.String,
	accountId: Schema.String,
	queueName: Schema.String,
	backlogMessages: Schema.Number,
	backlogMessagesMax: Schema.Number,
	backlogBytes: Schema.Number,
	consumerConcurrency: Schema.Number,
})

export type QueueRow = typeof QueueRow.Type

export const DurableObjectRow = Schema.Struct({
	serviceName: Schema.String,
	accountId: Schema.String,
	scriptName: Schema.String,
	requests: Schema.Number,
	errors: Schema.Number,
	errorRate: Schema.Number,
})

export type DurableObjectRow = typeof DurableObjectRow.Type

export const PlatformResources = Schema.Struct({
	queues: Schema.Array(QueueRow),
	durableObjects: Schema.Array(DurableObjectRow),
})

export type PlatformResources = typeof PlatformResources.Type

export const WorkerDetail = Schema.Struct({
	outcomeBuckets: Schema.Array(
		Schema.Struct({ bucket: Schema.String, status: Schema.String, requests: Schema.Number }),
	),
	latencyBuckets: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			cpuP50Ms: Schema.Number,
			cpuP99Ms: Schema.Number,
			durationP50Ms: Schema.Number,
			durationP99Ms: Schema.Number,
			doWallP50Ms: Schema.Number,
			doWallP99Ms: Schema.Number,
		}),
	),
	durableObjectBuckets: Schema.Array(
		Schema.Struct({ bucket: Schema.String, requests: Schema.Number, errors: Schema.Number }),
	),
})

export type WorkerDetail = typeof WorkerDetail.Type

/** The parts of a release the Worker page reads. */
export const Release = Schema.Struct({
	serviceName: Schema.String,
	commitSha: Schema.String,
	firstSeen: Schema.String,
	spanCount: Schema.Number,
	errorCount: Schema.Number,
})

export type Release = typeof Release.Type

/** The zone filters every zone read carries (`CloudflareFilters`, URL-shaped). */
export const ZoneFilters = Schema.Struct({
	hosts: Schema.optional(Schema.Array(Schema.String)),
	cacheStatuses: Schema.optional(Schema.Array(Schema.String)),
	statusClasses: Schema.optional(Schema.Array(Schema.String)),
	paths: Schema.optional(Schema.Array(Schema.String)),
	pathContains: Schema.optional(Schema.String),
	countries: Schema.optional(Schema.Array(Schema.String)),
	methods: Schema.optional(Schema.Array(Schema.String)),
	protocols: Schema.optional(Schema.Array(Schema.String)),
	deviceTypes: Schema.optional(Schema.Array(Schema.String)),
})

export type ZoneFilters = typeof ZoneFilters.Type

export const ZoneDetail = Schema.Struct({
	statusBuckets: Schema.Array(
		Schema.Struct({ bucket: Schema.String, statusClass: Schema.String, requests: Schema.Number }),
	),
	cacheBuckets: Schema.Array(
		Schema.Struct({ bucket: Schema.String, cacheStatus: Schema.String, requests: Schema.Number }),
	),
	latencyBuckets: Schema.Array(
		Schema.Struct({
			bucket: Schema.String,
			ttfbP50Ms: Schema.Number,
			ttfbP95Ms: Schema.Number,
			ttfbP99Ms: Schema.Number,
			originP50Ms: Schema.Number,
			originP95Ms: Schema.Number,
			originP99Ms: Schema.Number,
		}),
	),
	ignoredFilters: Schema.Array(Schema.String),
	latencyIgnoredFilters: Schema.Array(Schema.String),
})

export type ZoneDetail = typeof ZoneDetail.Type

export const ZoneDns = Schema.Struct({
	buckets: Schema.Array(
		Schema.Struct({ bucket: Schema.String, responseCode: Schema.String, queries: Schema.Number }),
	),
	names: Schema.Array(
		Schema.Struct({ queryName: Schema.String, queries: Schema.Number, nxdomain: Schema.Number }),
	),
	ignoredFilters: Schema.Array(Schema.String),
})

export type ZoneDns = typeof ZoneDns.Type

export const ZoneSecurity = Schema.Struct({
	buckets: Schema.Array(
		Schema.Struct({ bucket: Schema.String, action: Schema.String, events: Schema.Number }),
	),
	top: Schema.Array(
		Schema.Struct({
			source: Schema.String,
			action: Schema.String,
			ruleId: Schema.String,
			host: Schema.String,
			events: Schema.Number,
		}),
	),
	ignoredFilters: Schema.Array(Schema.String),
})

export type ZoneSecurity = typeof ZoneSecurity.Type

export const ZoneFacets = CloudflareInfraZoneFacetsResponse

export type ZoneFacets = CloudflareInfraZoneFacetsResponse

export const BreakdownDimension = Schema.Literals(CLOUDFLARE_BREAKDOWN_DIMENSIONS)

export type BreakdownDimension = typeof BreakdownDimension.Type

export const BreakdownTotal = Schema.Struct({
	key: Schema.String,
	requests: Schema.Number,
	errors5xx: Schema.Number,
	errorRate: Schema.Number,
	bytes: Schema.Number,
	share: Schema.Number,
})

export type BreakdownTotal = typeof BreakdownTotal.Type

export const ZoneBreakdown = Schema.Struct({
	totals: Schema.Array(BreakdownTotal),
	coverage: Schema.Number,
	coverageStart: Schema.NullOr(Schema.String),
	ignoredFilters: Schema.Array(Schema.String),
})

export type ZoneBreakdown = typeof ZoneBreakdown.Type

export const TopTraffic = Schema.Struct({
	unavailableReason: Schema.NullOr(Schema.String),
	rows: Schema.Array(
		Schema.Struct({
			key: Schema.String,
			requests: Schema.Number,
			bytes: Schema.Number,
			errors5xx: Schema.Number,
			errorRate: Schema.Number,
		}),
	),
})

export type TopTraffic = typeof TopTraffic.Type
