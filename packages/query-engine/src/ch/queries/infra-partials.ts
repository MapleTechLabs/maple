// Infra series partials: one series' stats over part of the window, from `infra_metrics_hourly` (whole
// hours) or raw points (the edges, or everything without migration 0078). Queries re-aggregate them as
// they would raw points: a mean is sum(Total) / sum(Samples), a last value argMax(Latest, LastSeen).

import { Array as Arr, type DateTime, Schema } from "effect"
import * as CH from "@maple-dev/effect-orm/expr"
import * as T from "@maple-dev/effect-orm/clickhouse"
import { from, fromUnion, param, unionAll, type ColumnAccessor } from "@maple-dev/effect-orm/clickhouse"
import * as Datasources from "@maple/domain/tinybird/datasources"
import {
	type INFRA_ROLLUP_METRICS,
	type INFRA_ROLLUP_POINT_KEYS,
	type INFRA_ROLLUP_RESOURCE_KEYS,
} from "@maple/domain/infra-rollup"
import { orgIdParam } from "../tables"
import { edgeCondition, hourGrain, utcInteriorConditions } from "./rollup-splice"
import { finiteOrZero } from "./format"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "../../datetime"

export type InfraMetric = (typeof INFRA_ROLLUP_METRICS)[number]
export type InfraResourceKey = (typeof INFRA_ROLLUP_RESOURCE_KEYS)[number]
export type InfraPointKey = (typeof INFRA_ROLLUP_POINT_KEYS)[number]

/** A map read only by the keys the rollup keeps: reading a dropped key is a type error, not an empty hour. */
export interface KeyedMap<K extends string> {
	readonly get: (key: K) => CH.Expr<string>
}

/** A series' identity, the same on a raw point and on a partial; a partial reads only the keys it kept. */
export interface InfraSeries<
	RK extends InfraResourceKey = InfraResourceKey,
	PK extends InfraPointKey = InfraPointKey,
> {
	readonly metricName: CH.Expr<string>
	readonly resource: KeyedMap<RK>
	readonly point: KeyedMap<PK>
}

/**
 * Where the infra queries read: whole hours from `infra_metrics_hourly` and raw points at the
 * edges, or raw points only, for a cluster without migration 0078.
 */
export type InfraTier = "hourly" | "raw"

export type InfraTable = "sum" | "gauge"

/** The raw tables a read spans: the sender's datapoint type decides the table, so some read both. */
export type InfraTables = InfraTable | "both"

export interface InfraPartialsOpts<RK extends InfraResourceKey, PK extends InfraPointKey> {
	readonly tier: InfraTier
	readonly tables: InfraTables
	readonly metrics: ReadonlyArray<InfraMetric>
	/**
	 * The keys the query reads off a partial: a partial is one series of these keys only, so raw points
	 * group by a few map reads rather than whole maps.
	 */
	readonly resourceKeys: ReadonlyArray<RK>
	readonly pointKeys: ReadonlyArray<PK>
	/** Series filters, applied to raw points and rollup rows alike (any key the rollup keeps). */
	readonly where: (series: InfraSeries) => ReadonlyArray<CH.Condition | undefined>
}

const keyed = <K extends string>(map: { get: (key: string) => CH.Expr<string> }): KeyedMap<K> => ({
	get: (key) => map.get(key),
})

const STRING_MAP = T.map(T.string, T.string)

/** `map(key, source[key], ...)` over `keys`, typed like the rollup's maps. */
const keysMap = (source: string, keys: ReadonlyArray<string>) =>
	CH.rawExpr(
		`CAST(map(${Arr.join(
			Arr.map(keys, (key) => `'${key}', ${source}['${key}']`),
			", ",
		)}), 'Map(LowCardinality(String), String)')`,
		STRING_MAP,
	)

type RawColumns =
	| ColumnAccessor<typeof Datasources.metricsSum.columns>
	| ColumnAccessor<typeof Datasources.metricsGauge.columns>

/** A raw point's series identity. */
export const rawInfraSeries = ($: RawColumns): InfraSeries => ({
	metricName: $.MetricName,
	resource: keyed($.ResourceAttributes),
	point: keyed($.Attributes),
})

/** One table's raw points per series; on the hourly tier only the partial hours the rollup leaves out. */
const rawPartials = <RK extends InfraResourceKey, PK extends InfraPointKey>(
	table: InfraTable,
	opts: InfraPartialsOpts<RK, PK>,
) =>
	from(table === "sum" ? Datasources.metricsSum : Datasources.metricsGauge)
		.select(($) => ({
			MetricName: $.MetricName,
			Resource: keysMap("ResourceAttributes", opts.resourceKeys),
			Point: keysMap("Attributes", opts.pointKeys),
			Total: CH.sum($.Value),
			Samples: CH.count(),
			Peak: CH.max_($.Value),
			Floor: CH.min_($.Value),
			PositiveTotal: CH.sumIf($.Value, $.Value.gt(0)),
			PositiveSamples: CH.countIf($.Value.gt(0)),
			PositiveFloor: CH.rawExpr("min(if(Value > 0, Value, inf))", T.float64),
			FirstSeen: CH.min_($.TimeUnix),
			LastSeen: CH.max_($.TimeUnix),
			Earliest: CH.argMin($.Value, $.TimeUnix),
			Latest: CH.argMax($.Value, $.TimeUnix),
			PeakAt: CH.argMax($.TimeUnix, $.Value.mul(4294967296).sub(CH.toUnixTimestamp($.TimeUnix))),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.inList($.MetricName, opts.metrics),
			// The start floored to the second, as the splice floors it: with the exact bound, a start just
			// past an hour would drop that hour's first points from raw but keep them in the rollup.
			CH.rawCond(`TimeUnix >= ${hourGrain.startDt}`),
			$.TimeUnix.lte(param.dateTime("endTime")),
			CH.whenTrue(opts.tier === "hourly", () => edgeCondition("TimeUnix")),
			...opts.where(rawInfraSeries($)),
		])
		.groupBy("MetricName", "Resource", "Point")

/** The same per series from the rollup's whole hours. */
const hourlyPartials = <RK extends InfraResourceKey, PK extends InfraPointKey>(
	opts: InfraPartialsOpts<RK, PK>,
) =>
	from(Datasources.infraMetricsHourly)
		.select(($) => ({
			MetricName: $.MetricName,
			// Qualified, so the column is read and not the alias of the same name.
			Resource: keysMap("infra_metrics_hourly.Resource", opts.resourceKeys),
			Point: keysMap("infra_metrics_hourly.Point", opts.pointKeys),
			Total: CH.sum($.Total),
			Samples: CH.sum($.Samples),
			Peak: CH.max_($.Peak),
			Floor: CH.min_($.Floor),
			PositiveTotal: CH.sum($.PositiveTotal),
			PositiveSamples: CH.sum($.PositiveSamples),
			PositiveFloor: CH.min_($.PositiveFloor),
			FirstSeen: CH.rawExpr("min(FirstSeen)", T.dateTime64),
			LastSeen: CH.rawExpr("max(LastSeen)", T.dateTime64),
			Earliest: CH.rawExpr("argMinMerge(Earliest)", T.float64),
			Latest: CH.rawExpr("argMaxMerge(Latest)", T.float64),
			PeakAt: CH.rawExpr("argMaxMerge(PeakAt)", T.dateTime64),
		}))
		.where(($) => [
			$.OrgId.eq(orgIdParam),
			CH.inList($.MetricType, opts.tables === "both" ? ["sum", "gauge"] : [opts.tables]),
			CH.inList($.MetricName, opts.metrics),
			...utcInteriorConditions($.Hour),
			...opts.where({ metricName: $.MetricName, resource: keyed($.Resource), point: keyed($.Point) }),
		])
		.groupBy("MetricName", "Resource", "Point")

const unionOf = <RK extends InfraResourceKey, PK extends InfraPointKey>(
	opts: InfraPartialsOpts<RK, PK>,
	alias: string,
) => {
	if (opts.tables === "both") {
		const sum = rawPartials("sum", opts)
		const gauge = rawPartials("gauge", opts)
		return fromUnion(
			opts.tier === "hourly" ? unionAll(hourlyPartials(opts), sum, gauge) : unionAll(sum, gauge),
			alias,
		)
	}
	const raw = rawPartials(opts.tables, opts)
	return fromUnion(opts.tier === "hourly" ? unionAll(hourlyPartials(opts), raw) : unionAll(raw), alias)
}

/**
 * Every matching series' partials over the window, from the tier `opts.tier` names, and the accessor for
 * a partial row's series, which reads only `opts.resourceKeys` and `opts.pointKeys`.
 */
export const infraPartials = <RK extends InfraResourceKey, PK extends InfraPointKey = never>(
	opts: InfraPartialsOpts<RK, PK>,
	alias = "infra_partials",
) => ({
	query: unionOf(opts, alias),
	series: ($: PartialColumns): InfraSeries<RK, PK> => ({
		metricName: $.MetricName,
		resource: typedKeys($.Resource),
		point: typedKeys($.Point),
	}),
})

/** The columns of a partial row, as the outer query's accessor sees them. */
export interface PartialColumns {
	readonly MetricName: CH.Expr<string>
	/** Read through `infraPartials(...).series`, which allows only the keys the read kept. */
	readonly Resource: unknown
	readonly Point: unknown
	readonly Total: CH.Expr<number>
	readonly Samples: CH.Expr<number>
	readonly Peak: CH.Expr<number>
	readonly Floor: CH.Expr<number>
	readonly PositiveTotal: CH.Expr<number>
	readonly PositiveSamples: CH.Expr<number>
	readonly PositiveFloor: CH.Expr<number>
	readonly FirstSeen: CH.Expr<DateTime.Utc>
	readonly LastSeen: CH.Expr<DateTime.Utc>
	readonly Earliest: CH.Expr<number>
	readonly Latest: CH.Expr<number>
	readonly PeakAt: CH.Expr<DateTime.Utc>
}

// A map read on a union column carries no type, which would drop the whole row's derived schema:
// `arrayElement(map, key)` is the same read as `map[key]`, typed.
const typedKeys = <K extends string>(map: unknown): KeyedMap<K> => ({
	get: (key) => CH.compileTypedFnCall("arrayElement", Schema.String, map, CH.lit(key)),
})

/** `avgIf(Value, cond)` over raw points, as partials: 0 where nothing matched. */
export const meanIf = ($: PartialColumns, cond: CH.Condition) =>
	finiteOrZero(CH.sumIf($.Total, cond).div(CH.sumIf($.Samples, cond)))

/** `maxIf(Value, cond)` over raw points, as partials: 0 where nothing matched. */
export const peakIf = ($: PartialColumns, cond: CH.Condition) => finiteOrZero(CH.maxIf($.Peak, cond))

const HOUR_MS = 3_600_000
const SNAP_START_MS = 6 * HOUR_MS

/**
 * The start a window of six hours or more reads from: rounded down to the hour, so the rollup answers
 * the first hour and no raw edge reads that day's partition (raw points sort by series, then time, so a
 * day partition prunes no further). That adds at most 59 minutes at the far end of a long window.
 */
export const infraWindowStart = (startTime: string, endTime: string): string => {
	const start = parseWarehouseDateTime(startTime)
	return parseWarehouseDateTime(endTime) - start >= SNAP_START_MS
		? formatWarehouseDateTime(Math.floor(start / HOUR_MS) * HOUR_MS)
		: startTime
}
