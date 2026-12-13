// Typed SLO Queries
//
// An SLO counts a service's entry-point spans (the spans the service overview counts) as good
// or bad. Counts are sampling-weighted (`SampleRate`), like the service overview's estimates.

import { Number as Num, Schema } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import { fromUnion, param, unionAll } from "@maple-dev/effect-orm/clickhouse"
import { from } from "@maple-dev/effect-orm/clickhouse"
import type { SloLatencyThresholdMs } from "@maple/primitives"
import type { SloSli } from "@maple/domain/slo"
import { SLO_LATENCY_COVERAGE_COLUMN, sloLatencyColumnName } from "@maple/domain/tinybird"
import { DateTimeUtcFromWarehouse } from "../../datetime"
import { CHNumber } from "../schema"
import * as Datasources from "@maple/domain/tinybird/datasources"
import { orgIdParam } from "../tables"
import { serviceOverviewWhereConditions } from "./query-helpers"
import { edgeCondition, hourGrain, minuteGrain, utcInteriorConditions } from "./rollup-splice"

export interface SloSliQueryOpts {
	readonly serviceName: string
	/** Empty counts every environment. */
	readonly environments: readonly string[]
	readonly sli: SloSli
}

/**
 * How a read tiles its window:
 * - `window`: one row for the whole range. Raw spans cover only the partial minutes at each
 *   end, the minutely rollup the partial hours, the hourly rollup the rest.
 * - `hour`: rows bucketed by `bucketSeconds`, a whole number of hours.
 * - `minute`: rows bucketed by `bucketSeconds`, a whole number of minutes under an hour.
 */
export type SloReadGrain = "window" | "hour" | "minute"

/** Which spans a read counts: one or more services, optionally some environments. */
interface SloScope {
	readonly serviceNames: readonly string[]
	/** Empty counts every environment. */
	readonly environments: readonly string[]
	readonly sli: SloSli
}

const scopeOf = (opts: SloSliQueryOpts): SloScope => ({
	serviceNames: [opts.serviceName],
	environments: opts.environments,
	sli: opts.sli,
})

const serviceCondition = (column: CH.Expr<string>, serviceNames: readonly string[]) =>
	serviceNames.length === 1 && serviceNames[0] !== undefined
		? column.eq(serviceNames[0])
		: CH.inList(column, serviceNames)

/** Every tier groups by these, so a read can sum them away or keep a row per service. */
const BUCKET_KEYS = ["bBucket", "bService", "bEnv"] as const

const rollupFilters = <
	A extends {
		readonly OrgId: CH.Expr<string>
		readonly ServiceName: CH.Expr<string>
		readonly DeploymentEnv: CH.Expr<string>
	},
>(
	$: A,
	opts: SloScope,
) => [
	$.OrgId.eq(orgIdParam),
	serviceCondition($.ServiceName, opts.serviceNames),
	opts.environments.length > 0 ? CH.inList($.DeploymentEnv, opts.environments) : undefined,
]

const nanos = (ms: number) => Num.multiply(ms, 1_000_000)

/** Exact counts from the per-span projection, for the partial buckets at the window's ends. */
const rawEdges = (opts: SloScope, grain: "hour" | "minute") =>
	from(Datasources.serviceOverviewSpans)
		.select(($) => ({
			bBucket: grain === "minute" ? CH.toStartOfMinute($.Timestamp) : CH.toStartOfHour($.Timestamp),
			bService: $.ServiceName,
			bEnv: $.DeploymentEnv,
			bSamples: CH.count(),
			bTotal: CH.sum($.SampleRate),
			bGood: CH.sumIf(
				$.SampleRate,
				opts.sli._tag === "availability"
					? $.StatusCode.neq("Error")
					: $.Duration.lt(nanos(opts.sli.thresholdMs)),
			),
		}))
		.where(($) => [
			...serviceOverviewWhereConditions($, {
				serviceNames: opts.serviceNames,
				environments: opts.environments,
			}),
			edgeCondition("Timestamp", grain === "minute" ? minuteGrain : hourGrain),
		])
		.groupBy(...BUCKET_KEYS)

type LadderColumns = {
	readonly [K in `EstimatedUnder${SloLatencyThresholdMs}Ms`]: CH.Expr<number>
} & { readonly EstimatedLadderSpanCount: CH.Expr<number> }

/**
 * A rollup row's counts: every span and the non-errors, or for latency the spans the ladder
 * covers and those under the threshold. Buckets written before the ladder cover nothing, so
 * they drop out of a latency SLI instead of reading as all slow.
 */
const rollupCounts = <
	A extends {
		readonly SpanCount: CH.Expr<number>
		readonly EstimatedSpanCount: CH.Expr<number>
		readonly EstimatedErrorCount: CH.Expr<number>
	} & LadderColumns,
>(
	$: A,
	sli: SloSli,
) =>
	sli._tag === "availability"
		? {
				bSamples: CH.sum($.SpanCount),
				bTotal: CH.sum($.EstimatedSpanCount),
				bGood: CH.sum($.EstimatedSpanCount).sub(CH.sum($.EstimatedErrorCount)),
			}
		: {
				bSamples: CH.sum($.SpanCount),
				bTotal: CH.sum($[SLO_LATENCY_COVERAGE_COLUMN]),
				bGood: CH.sum($[sloLatencyColumnName(sli.thresholdMs)]),
			}

const hourlyInterior = (opts: SloScope) =>
	from(Datasources.serviceOverviewHourly)
		.select(($) => ({
			bBucket: $.Hour,
			bService: $.ServiceName,
			bEnv: $.DeploymentEnv,
			...rollupCounts($, opts.sli),
		}))
		.where(($) => [...rollupFilters($, opts), ...utcInteriorConditions($.Hour)])
		.groupBy(...BUCKET_KEYS)

const minutelyInterior = (opts: SloScope, withinHours: boolean) =>
	from(Datasources.serviceOverviewMinutely)
		.select(($) => ({
			bBucket: $.Minute,
			bService: $.ServiceName,
			bEnv: $.DeploymentEnv,
			...rollupCounts($, opts.sli),
		}))
		.where(($) => [
			...rollupFilters($, opts),
			...utcInteriorConditions($.Minute, minuteGrain),
			// With the hourly tier present, only the partial hours at each end.
			withinHours ? edgeCondition("Minute", hourGrain) : undefined,
		])
		.groupBy(...BUCKET_KEYS)

const sloBuckets = (opts: SloScope, grain: SloReadGrain) => {
	switch (grain) {
		case "window":
			return fromUnion(
				unionAll(rawEdges(opts, "minute"), minutelyInterior(opts, true), hourlyInterior(opts)),
				"slo_buckets",
			)
		case "hour":
			return fromUnion(unionAll(rawEdges(opts, "hour"), hourlyInterior(opts)), "slo_buckets")
		case "minute":
			return fromUnion(unionAll(rawEdges(opts, "minute"), minutelyInterior(opts, false)), "slo_buckets")
	}
}

export const sloTotalsRowSchema = Schema.Struct({
	/** Sampling-weighted entry-point spans in the window. */
	total: CHNumber,
	/** The good ones among them. */
	good: CHNumber,
	/** Spans actually recorded, before sampling weights. */
	samples: CHNumber,
})

export type SloTotalsOutput = typeof sloTotalsRowSchema.Type

/** Good and total events over `[startTime, endTime]`, one row. */
export function sloTotalsQuery(opts: SloSliQueryOpts) {
	return sloBuckets(scopeOf(opts), "window")
		.select(($) => ({
			total: CH.sum($.bTotal),
			good: CH.sum($.bGood),
			samples: CH.sum($.bSamples),
		}))
		.format("JSON")
}

export const sloBucketsRowSchema = Schema.Struct({
	bucket: DateTimeUtcFromWarehouse,
	...sloTotalsRowSchema.fields,
})

export type SloBucketsOutput = typeof sloBucketsRowSchema.Type

/**
 * Good and total events per `bucketSeconds` over `[startTime, endTime]`. `hour` needs a bucket
 * that is a whole number of hours; `minute` a whole number of minutes under an hour, since an
 * hourly row has no position inside a sub-hour bucket.
 */
export function sloBucketsQuery(opts: SloSliQueryOpts, grain: "hour" | "minute") {
	return sloBuckets(scopeOf(opts), grain)
		.select(($) => ({
			bucket: CH.toStartOfInterval($.bBucket, param.int("bucketSeconds")),
			total: CH.sum($.bTotal),
			good: CH.sum($.bGood),
			samples: CH.sum($.bSamples),
		}))
		.groupBy("bucket")
		.orderBy(["bucket", "asc"])
		.format("JSON")
}

/** A batch read: every service at once, every environment, one row per (service, environment). */
export interface SloGroupQueryOpts {
	readonly serviceNames: readonly string[]
	readonly sli: SloSli
}

export const sloTotalsByServiceRowSchema = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	...sloTotalsRowSchema.fields,
})

export type SloTotalsByServiceOutput = typeof sloTotalsByServiceRowSchema.Type

/** `sloTotalsQuery` for many services in one read: the SLOs tab sums the rows each SLO counts. */
export function sloTotalsByServiceQuery(opts: SloGroupQueryOpts) {
	return sloBuckets({ serviceNames: opts.serviceNames, environments: [], sli: opts.sli }, "window")
		.select(($) => ({
			serviceName: $.bService,
			environment: $.bEnv,
			total: CH.sum($.bTotal),
			good: CH.sum($.bGood),
			samples: CH.sum($.bSamples),
		}))
		.groupBy("serviceName", "environment")
		.format("JSON")
}

export const sloBurnByServiceRowSchema = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	total5: CHNumber,
	good5: CHNumber,
	samples5: CHNumber,
	total30: CHNumber,
	good30: CHNumber,
	samples30: CHNumber,
	total60: CHNumber,
	good60: CHNumber,
	samples60: CHNumber,
	total120: CHNumber,
	good120: CHNumber,
	samples120: CHNumber,
	total360: CHNumber,
	good360: CHNumber,
	samples360: CHNumber,
	total1440: CHNumber,
	good1440: CHNumber,
	samples1440: CHNumber,
})

export type SloBurnByServiceOutput = typeof sloBurnByServiceRowSchema.Type

/** Minute buckets in the `minutes` before `endTime`, as the burn windows count them. */
const inLastMinutes = (minutes: number) =>
	CH.rawCond(
		`(bBucket >= ${minuteGrain.endDt} - INTERVAL ${minutes} MINUTE AND bBucket < ${minuteGrain.endDt})`,
	)

/**
 * The 5m to 24h burn windows ending at `endTime` for many services in one minute-grain read
 * over `[startTime, endTime]` (the 24h lookback), one row per (service, environment).
 */
export function sloBurnByServiceQuery(opts: SloGroupQueryOpts) {
	return sloBuckets({ serviceNames: opts.serviceNames, environments: [], sli: opts.sli }, "minute")
		.select(($) => ({
			serviceName: $.bService,
			environment: $.bEnv,
			total5: CH.sumIf($.bTotal, inLastMinutes(5)),
			good5: CH.sumIf($.bGood, inLastMinutes(5)),
			samples5: CH.sumIf($.bSamples, inLastMinutes(5)),
			total30: CH.sumIf($.bTotal, inLastMinutes(30)),
			good30: CH.sumIf($.bGood, inLastMinutes(30)),
			samples30: CH.sumIf($.bSamples, inLastMinutes(30)),
			total60: CH.sumIf($.bTotal, inLastMinutes(60)),
			good60: CH.sumIf($.bGood, inLastMinutes(60)),
			samples60: CH.sumIf($.bSamples, inLastMinutes(60)),
			total120: CH.sumIf($.bTotal, inLastMinutes(120)),
			good120: CH.sumIf($.bGood, inLastMinutes(120)),
			samples120: CH.sumIf($.bSamples, inLastMinutes(120)),
			total360: CH.sumIf($.bTotal, inLastMinutes(360)),
			good360: CH.sumIf($.bGood, inLastMinutes(360)),
			samples360: CH.sumIf($.bSamples, inLastMinutes(360)),
			total1440: CH.sumIf($.bTotal, inLastMinutes(1440)),
			good1440: CH.sumIf($.bGood, inLastMinutes(1440)),
			samples1440: CH.sumIf($.bSamples, inLastMinutes(1440)),
		}))
		.groupBy("serviceName", "environment")
		.format("JSON")
}
