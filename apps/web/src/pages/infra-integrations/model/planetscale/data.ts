import { V2PlanetScaleDatabaseList, V2PlanetScaleIntegration } from "@maple/domain/http/v2"
import { Schema } from "effect"

// The PlanetScale reads both pages share, as Effects each page wraps in its own Commands.

export const PlanetscaleStatus = V2PlanetScaleIntegration

export type PlanetscaleStatus = V2PlanetScaleIntegration

export const DatabaseList = V2PlanetScaleDatabaseList

export type DatabaseList = V2PlanetScaleDatabaseList

/** `PlanetScaleDatabaseStat` (`@maple/web-data/warehouse/service-map`). */
export const DatabaseStat = Schema.Struct({
	database: Schema.String,
	connectionsAvg: Schema.Number,
	connectionsMax: Schema.Number,
	cpuMaxPercent: Schema.Number,
	memMaxPercent: Schema.Number,
	replicaLagMaxSeconds: Schema.Number,
	storageUsedPercent: Schema.NullOr(Schema.Number),
})

export type DatabaseStat = typeof DatabaseStat.Type

export const BranchStat = Schema.Struct({ ...DatabaseStat.fields, branch: Schema.String })

export type BranchStat = typeof BranchStat.Type

export const TimeseriesRow = Schema.Struct({
	bucket: Schema.String,
	connectionsAvg: Schema.Number,
	cpuMaxPercent: Schema.Number,
	memMaxPercent: Schema.Number,
	replicaLagMaxSeconds: Schema.Number,
	storageUsedPercent: Schema.NullOr(Schema.Number),
	storageCapacityBytes: Schema.NullOr(Schema.Number),
	storageUsedBytes: Schema.NullOr(Schema.Number),
	walBytes: Schema.NullOr(Schema.Number),
	queriesSamples: Schema.Number,
	queries: Schema.NullOr(Schema.Number),
	queryErrors: Schema.NullOr(Schema.Number),
	rowsSamples: Schema.Number,
	rowsRead: Schema.NullOr(Schema.Number),
	rowsWritten: Schema.NullOr(Schema.Number),
	latencySamples: Schema.Number,
	latencyP50Ms: Schema.NullOr(Schema.Number),
	latencyP95Ms: Schema.NullOr(Schema.Number),
	latencyP99Ms: Schema.NullOr(Schema.Number),
	iopsSamples: Schema.Number,
	iops: Schema.NullOr(Schema.Number),
	rssSamples: Schema.Number,
	cacheSamples: Schema.Number,
	memRssBytes: Schema.NullOr(Schema.Number),
	memCacheBytes: Schema.NullOr(Schema.Number),
	clusterSamples: Schema.Number,
	clusterName: Schema.NullOr(Schema.String),
	clusterCpuCores: Schema.NullOr(Schema.Number),
	clusterRamBytes: Schema.NullOr(Schema.Number),
})

export type TimeseriesRow = typeof TimeseriesRow.Type

export const EventEntry = Schema.Struct({
	id: Schema.String,
	databaseName: Schema.String,
	branchName: Schema.String,
	category: Schema.String,
	eventType: Schema.String,
	state: Schema.NullOr(Schema.String),
	externalId: Schema.String,
	title: Schema.String,
	source: Schema.String,
	actorLogin: Schema.NullOr(Schema.String),
	url: Schema.NullOr(Schema.String),
	occurredAt: Schema.Number,
})

export type EventEntry = typeof EventEntry.Type

export const QueryInsight = Schema.Struct({
	fingerprint: Schema.String,
	normalizedSql: Schema.String,
	statementType: Schema.NullOr(Schema.String),
	queryCount: Schema.Number,
	errorCount: Schema.Number,
	errorRate: Schema.Number,
	totalDurationMillis: Schema.Number,
	timePerQueryMillis: Schema.Number,
	p50LatencyMillis: Schema.Number,
	p99LatencyMillis: Schema.Number,
	rowsReadPerQuery: Schema.Number,
	lastRunAt: Schema.NullOr(Schema.Number),
})

export const QueryInsights = Schema.Struct({
	branch: Schema.String,
	unavailableReason: Schema.NullOr(Schema.String),
	rows: Schema.Array(QueryInsight),
})

export type QueryInsights = typeof QueryInsights.Type

export const TimeseriesInput = Schema.Struct({
	database: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	bucketSeconds: Schema.Number,
	branch: Schema.optionalKey(Schema.String),
})

export type TimeseriesInput = typeof TimeseriesInput.Type

export const EpochWindowInput = Schema.Struct({
	database: Schema.String,
	startTime: Schema.Number,
	endTime: Schema.Number,
	branch: Schema.optionalKey(Schema.String),
	limit: Schema.optionalKey(Schema.Number),
})

export type EpochWindowInput = typeof EpochWindowInput.Type
