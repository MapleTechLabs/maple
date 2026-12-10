import { GCP_INFRA_SERVICE_IDS } from "@maple/domain/gcp-infra"
import {
	GcpCloudSqlTopQueriesResponse,
	GcpInfraTimeseriesResponse,
	GcpResourcesResponse,
} from "@maple/domain/http"
import { V2GcpIntegration } from "@maple/domain/http/v2"
import { getGcpInfraFleet } from "@maple/web-data/warehouse/gcp-infra"
import { Effect, Schema } from "effect"
import { settled } from "@maple/views/data/load-failure"
import type { TimeWindow } from "../../../../data/time-range"
import { MapleInternalApiClient } from "../../../../platform/api-clients"

// The Google Cloud reads, as Effects the pages wrap in their own Commands.

export const GcpStatus = V2GcpIntegration

export type GcpStatus = V2GcpIntegration

export const Resources = GcpResourcesResponse

export type Resources = GcpResourcesResponse

export const ServiceId = Schema.Literals(GCP_INFRA_SERVICE_IDS)

/** `GcpFleetRead`: one service's metric points, or that its read failed. */
export const FleetRead = Schema.Struct({
	service: ServiceId,
	points: Schema.Array(
		Schema.Struct({
			keys: Schema.Array(Schema.String),
			metric: Schema.String,
			label: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
		}),
	),
	failed: Schema.Boolean,
})

export type FleetRead = typeof FleetRead.Type

export const SparkRead = Schema.Struct({
	service: ServiceId,
	points: Schema.Array(
		Schema.Struct({
			keys: Schema.Array(Schema.String),
			bucket: Schema.String,
			metric: Schema.String,
			total: Schema.Number,
			samples: Schema.Number,
		}),
	),
})

export type SparkRead = typeof SparkRead.Type

/** Presence, then every reporting service's metrics. */
export const loadFleet = (window: TimeWindow) =>
	getGcpInfraFleet({ data: window }).pipe(
		Effect.map((response): ReadonlyArray<FleetRead> => response.services),
		settled,
	)

export const ResourcesQuery = Schema.Struct({
	assetType: Schema.optionalKey(Schema.String),
	projectId: Schema.optionalKey(Schema.String),
})

export type ResourcesQuery = typeof ResourcesQuery.Type

export const loadResources = (query: ResourcesQuery) =>
	Effect.gen(function* () {
		const client = yield* MapleInternalApiClient
		return yield* client.integrations.gcpResources({ query })
	}).pipe(settled)

export const BucketPoint = GcpInfraTimeseriesResponse.fields.data.value

export type BucketPoint = typeof BucketPoint.Type

export const Statement = GcpCloudSqlTopQueriesResponse.fields.data.value

export type Statement = typeof Statement.Type

export const TraceSide = Schema.Struct({
	databases: Schema.Array(Schema.String),
	tracedQueries: Schema.Array(
		Schema.Struct({
			queryKey: Schema.String,
			sampleStatement: Schema.String,
			sampleService: Schema.String,
			serviceCount: Schema.Number,
			estimatedQueryCount: Schema.Number,
			p95DurationMs: Schema.Number,
		}),
	),
	services: Schema.Number,
})

export type TraceSide = typeof TraceSide.Type

/** One client span of a statement's traced shapes. */
export const StatementSpan = Schema.Struct({
	traceId: Schema.String,
	spanId: Schema.String,
	serviceName: Schema.String,
	timestamp: Schema.String,
	durationMs: Schema.Number,
})

export type StatementSpan = typeof StatementSpan.Type

export const StatementSpansInput = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	databases: Schema.Array(Schema.String),
	queryKeys: Schema.Array(Schema.String),
})

export type StatementSpansInput = typeof StatementSpansInput.Type

/** The entry spans the trace-gap callout counts errors on: `ServiceOverview`'s fields it reads. */
export const OverviewRow = Schema.Struct({
	serviceName: Schema.String,
	errorRate: Schema.Number,
	throughput: Schema.Number,
})

export type OverviewRow = typeof OverviewRow.Type
