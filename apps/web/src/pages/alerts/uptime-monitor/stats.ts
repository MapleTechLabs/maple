/** The uptime monitor page's check stats: the window's checks, read from their spans. */
import { UptimeMonitorId } from "@maple/domain"
import { Schema } from "effect"

export const UptimeWindow = Schema.Literals(["1h", "24h", "7d"])
export type UptimeWindow = typeof UptimeWindow.Type

/** `ServiceDetailTimeSeriesPoint`, the fields the latency chart and the KPIs read. */
export const CheckPoint = Schema.Struct({
	bucket: Schema.String,
	errorRate: Schema.Number,
	p50LatencyMs: Schema.Number,
	p95LatencyMs: Schema.Number,
	p99LatencyMs: Schema.Number,
	totalCount: Schema.Number,
	partial: Schema.Boolean,
})
export type CheckPoint = typeof CheckPoint.Type

/** An HTTP check's phases in ms; null on a check that recorded none (TCP, DNS, older checks). */
export const CheckPhases = Schema.Struct({
	dnsMs: Schema.Number,
	connectMs: Schema.Number,
	tlsMs: Schema.Number,
	ttfbMs: Schema.Number,
	transferMs: Schema.Number,
})
export type CheckPhases = typeof CheckPhases.Type

/** `UptimeCheckSample`: one check, from its span. */
export const CheckSample = Schema.Struct({
	at: Schema.String,
	durationMs: Schema.Number,
	ok: Schema.Boolean,
	statusCode: Schema.NullOr(Schema.Number),
	error: Schema.NullOr(Schema.String),
	traceId: Schema.String,
	phases: Schema.NullOr(CheckPhases),
})
export type CheckSample = typeof CheckSample.Type
/** `UptimePhaseTimingsPoint`: a bucket's mean phases (ms) over its checks that got a response. */
export const PhasePoint = Schema.Struct({
	bucket: Schema.String,
	timedChecks: Schema.Number,
	dnsMs: Schema.Number,
	connectMs: Schema.Number,
	tlsMs: Schema.Number,
	ttfbMs: Schema.Number,
	transferMs: Schema.Number,
})
export type PhasePoint = typeof PhasePoint.Type

/** `UptimeCheckStats` (@maple/web-data/warehouse/uptime): the window's checks from their spans. */
export const CheckStats = Schema.Struct({
	/** The monitor these were read for; a move to another keeps them until its own land. */
	monitorId: UptimeMonitorId,
	/** The window these were read for; a switch keeps showing them until the new ones land. */
	window: UptimeWindow,
	points: Schema.Array(CheckPoint),
	samples: Schema.Array(CheckSample),
	samplesTruncated: Schema.Boolean,
	samplesFailed: Schema.Boolean,
	/** The window's failed checks, newest first, capped at `UPTIME_FAILED_CHECK_LIST_LIMIT`. */
	failedSamples: Schema.Array(CheckSample),
	failedSamplesFailed: Schema.Boolean,
	windowStartMs: Schema.Number,
	windowEndMs: Schema.Number,
	checks: Schema.Number,
	failures: Schema.Number,
	p50Ms: Schema.NullOr(Schema.Number),
	p95Ms: Schema.NullOr(Schema.Number),
	p99Ms: Schema.NullOr(Schema.Number),
	phases: Schema.Array(PhasePoint),
	phasesFailed: Schema.Boolean,
})
export type CheckStats = typeof CheckStats.Type

/** The Checks table: the monitor's recent checks, or the window's failed ones. */
export const ChecksFilter = Schema.Literals(["all", "failed"])
export type ChecksFilter = typeof ChecksFilter.Type
