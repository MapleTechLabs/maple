import {
	resetAggregationForMetricType,
	type MetricsQueryDraft,
	type QueryBuilderMetricType,
} from "@maple/query-client/query-builder"
import { type MetricsQueryDraftSchema, toQueryBuilderMetricType } from "@maple/query-model"
import type { MetricRow } from "./shared"
import { METRICS_PERCENTILES, MetricsMetric } from "@maple/domain/query-engine"
import { normalizeKey, parseWhereClause, quoteWhereValue, splitWhereClause } from "@maple/domain/where-clause"
import { Number as Num, Array as Arr, Record as Rec, String as Str, Option, Schema } from "effect"

export interface QueryState {
	readonly type?: QueryBuilderMetricType | undefined
	readonly agg?: string | undefined
	readonly where?: string | undefined
	readonly groupBy?: string | undefined
	readonly step?: string | undefined
	readonly bd?: string | undefined
	readonly compare?: "previous_period" | undefined
}

/** The union of the catalog rows for one metric name. */
export interface CatalogSummary {
	readonly metricName: string
	readonly metricType: QueryBuilderMetricType
	readonly services: ReadonlyArray<string>
	readonly description: string
	readonly unit: string
	readonly dataPointCount: number
	readonly firstSeen: string
	readonly lastSeen: string
	readonly isMonotonic: boolean
	/** Every temporality a service reported the metric with in range; none when unknown. */
	readonly temporalities: MetricRow["temporalities"]
}

export const summarizeCatalogRows = (
	rows: ReadonlyArray<MetricRow>,
	metricName: string,
	metricType: QueryBuilderMetricType | undefined,
): CatalogSummary | null => {
	const named = Arr.filter(
		rows,
		(row) =>
			row.metricName === metricName &&
			toQueryBuilderMetricType(row.metricType) !== null &&
			(metricType === undefined || row.metricType === metricType),
	)
	const first = named[0]
	const firstType = first === undefined ? null : toQueryBuilderMetricType(first.metricType)
	if (first === undefined || firstType === null) return null
	// A name can hold several types: with none asked for, the summary is of the first row's alone.
	const matches = Arr.filter(named, (row) => row.metricType === first.metricType)
	return {
		metricName,
		metricType: firstType,
		services: [
			...new Set(
				Arr.filter(
					Arr.map(matches, (row) => row.serviceName),
					(name) => name !== "",
				),
			),
		],
		description: Option.getOrElse(
			Arr.findFirst(
				Arr.map(matches, (row) => row.metricDescription),
				(d) => d.length > 0,
			),
			() => "",
		),
		unit: Option.getOrElse(
			Arr.findFirst(
				Arr.map(matches, (row) => row.metricUnit),
				(u) => u.length > 0,
			),
			() => "",
		),
		dataPointCount: Arr.reduce(matches, 0, (total, row) => Num.sum(total, row.dataPointCount)),
		firstSeen: Arr.reduce(matches, first.firstSeen, (min, row) =>
			row.firstSeen < min ? row.firstSeen : min,
		),
		lastSeen: Arr.reduce(matches, first.lastSeen, (max, row) =>
			row.lastSeen > max ? row.lastSeen : max,
		),
		isMonotonic: Arr.some(matches, (row) => row.isMonotonic),
		temporalities: Arr.dedupe(Arr.flatMap(matches, (row) => row.temporalities)),
	}
}

export const defaultAggregation = (metricType: QueryBuilderMetricType, isMonotonic: boolean): string =>
	resetAggregationForMetricType(metricType === "sum" ? "rate" : "avg", metricType, isMonotonic)

/** The stable-id draft the chart, breakdown and actions share. */
export const buildMetricExplorerDraft = (summary: CatalogSummary, state: QueryState): MetricsQueryDraft => ({
	id: "metrics-explorer-a",
	name: "A",
	enabled: true,
	hidden: false,
	dataSource: "metrics",
	signalSource: "default",
	metricName: summary.metricName,
	metricType: summary.metricType,
	isMonotonic: summary.isMonotonic,
	whereClause: state.where ?? "",
	aggregation: resetAggregationForMetricType(
		state.agg ?? defaultAggregation(summary.metricType, summary.isMonotonic),
		summary.metricType,
		summary.isMonotonic,
	),
	stepInterval: state.step ?? "",
	orderByDirection: "desc",
	addOns: {
		groupBy: state.groupBy !== undefined && state.groupBy !== "",
		having: false,
		orderBy: false,
		limit: false,
		legend: false,
	},
	groupBy: state.groupBy === undefined || state.groupBy === "" ? [] : [state.groupBy],
	having: "",
	orderBy: "",
	limit: "",
	legend: "",
})

export const GROUP_BY_SERIES_LIMIT = 20

/** The chart's query: a group-by caps the series in SQL. */
export const chartQuery = (draft: MetricsQueryDraft): typeof MetricsQueryDraftSchema.Type =>
	draft.groupBy.length > 0 ? { ...draft, seriesLimit: String(GROUP_BY_SERIES_LIMIT) } : draft

/** The chart's comparison for the URL's `compare`: the window before, with no percent series. */
export const chartComparison = (compare: QueryState["compare"]) =>
	Option.getOrUndefined(
		Option.map(Option.fromNullishOr(compare), (mode) => ({ mode, includePercentChange: false })),
	)

type SeriesRow = Readonly<Record<string, string | number | boolean>>

/** A previous-window series as the query set reports it: its row key, and this window's series it shadows. */
type PreviousSeries = Readonly<{ name: string; current: string | null }>

/** The chart's rows, the row keys that are the previous window's, and why that window is missing. */
export type ComparedSeries = Readonly<{
	rows: ReadonlyArray<SeriesRow>
	previousSeries: ReadonlyArray<string>
	comparisonError: string | null
}>

/** A result with no compared window: every series is this window's. */
export const uncomparedSeries = (rows: ReadonlyArray<SeriesRow>): ComparedSeries => ({
	rows,
	previousSeries: [],
	comparisonError: null,
})

/** The rows with this window's series only. With no comparison every series is this window's. */
export const currentSeriesRows = (
	rows: ReadonlyArray<SeriesRow>,
	previousSeries: ReadonlyArray<string>,
): ReadonlyArray<SeriesRow> =>
	previousSeries.length === 0
		? rows
		: Arr.map(rows, (row) => Rec.filter(row, (_, key) => !Arr.contains(previousSeries, key)))

/**
 * A compared result without the previous series that have no current one: each window keeps its
 * own top series, so the two sets differ and an unpaired line compares with nothing. The origin
 * comes from the query set, never from the name: a group value may itself end in " (prev)".
 */
export const pairedSeries = (
	rows: ReadonlyArray<SeriesRow>,
	comparison: Readonly<{ previousSeries: ReadonlyArray<PreviousSeries>; previousError: string | null }>,
): ComparedSeries => {
	const namesOf = (isPaired: boolean) =>
		Arr.map(
			Arr.filter(comparison.previousSeries, (series) => (series.current !== null) === isPaired),
			(series) => series.name,
		)
	const dropped = namesOf(false)
	return {
		rows:
			dropped.length === 0
				? rows
				: Arr.map(rows, (row) => Rec.filter(row, (_, key) => !Arr.contains(dropped, key))),
		previousSeries: namesOf(true),
		comparisonError: comparison.previousError,
	}
}

/** With no breakdown a series is keyed by its query ("A"); its tooltip names the aggregation instead. */
export const seriesLabels = (
	rows: ReadonlyArray<SeriesRow>,
	draft: MetricsQueryDraft,
	previousSeries: ReadonlyArray<string>,
): Record<string, string> | undefined =>
	draft.groupBy.length > 0
		? undefined
		: Rec.fromEntries(
				Arr.map(
					Arr.filter(Rec.keys(rows[0] ?? {}), (key) => key !== "bucket"),
					(key) => [
						key,
						Arr.contains(previousSeries, key)
							? `${draft.aggregation}, previous period`
							: draft.aggregation,
					],
				),
			)

export const queryLabel = (draft: MetricsQueryDraft): string =>
	`${draft.aggregation}(${draft.metricName})${draft.groupBy[0] === undefined ? "" : ` by ${draft.groupBy[0]}`}`

export const SERVICE_KEY = "service.name"
export const BREAKDOWN_LIMIT = 10

// The aggregations whose result is in the metric's own unit; count and rate are not.
const UNIT_PRESERVING = new Set<string>([
	"avg",
	"min",
	"max",
	"sum",
	"latest",
	"increase",
	...Rec.keys(METRICS_PERCENTILES),
])

/** Whether a value under this aggregation still reads in the metric's declared unit. */
export const keepsMetricUnit = (aggregation: string): boolean => UNIT_PRESERVING.has(aggregation)

const isBreakdownAggregation = Schema.is(MetricsMetric)

/**
 * The breakdown ranks by the chart's aggregation: the engine reads it as the chart's query over
 * one bucket spanning the window, so a counter's bars are its rate, not its datapoint count.
 */
export const breakdownAggregation = (aggregation: string): MetricsMetric =>
	isBreakdownAggregation(aggregation) ? aggregation : "count"

export const RESOURCE_PREFIX = "resource."

/** Resource keys as group-by fields; `service.name` is the service field already. */
export const resourceFields = (keys: ReadonlyArray<string>): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(keys, (key) => key !== SERVICE_KEY),
		(key) => `${RESOURCE_PREFIX}${key}`,
	)

/** The fields the chart groups by: the service, the metric's datapoint attributes, then its resources'. */
export const groupByFields = (
	attributeKeys: ReadonlyArray<string>,
	resourceKeys: ReadonlyArray<string>,
): ReadonlyArray<string> => [
	SERVICE_KEY,
	...Arr.map(attributeKeys, (key) => `${ATTRIBUTE_PREFIX}${key}`),
	...resourceFields(resourceKeys),
]

const ATTRIBUTE_PREFIX = "attr."

const isQualifiedField = (key: string): boolean =>
	key === SERVICE_KEY || Str.startsWith(RESOURCE_PREFIX)(key) || Str.startsWith(ATTRIBUTE_PREFIX)(key)

/**
 * The breakdown's group-by column. The picker offers the chart's group-by fields, so a datapoint
 * attribute named `resource.host.name` is `attr.resource.host.name` and cannot be read as the
 * resource's. A bare key is a datapoint attribute from a link older than the qualified values.
 */
export const breakdownGroupBy = (key: string): string =>
	isQualifiedField(key) ? key : `${ATTRIBUTE_PREFIX}${key}`

export const buildBreakdownDraft = (draft: MetricsQueryDraft, groupBy: string): MetricsQueryDraft => ({
	...draft,
	id: "metrics-explorer-breakdown",
	aggregation: breakdownAggregation(draft.aggregation),
	groupBy: [groupBy],
	addOns: { ...draft.addOns, groupBy: true, limit: true },
	limit: String(BREAKDOWN_LIMIT),
})

/** Attribute keys are case-sensitive; the named fields also go by other names (`service`). */
const equalityKeysOf = (clause: string): ReadonlyArray<string> =>
	Arr.map(
		Arr.filter(parseWhereClause(clause).clauses, ({ operator }) => operator === "="),
		({ key, rawKey }) =>
			Str.startsWith(ATTRIBUTE_PREFIX)(key) || Str.startsWith(RESOURCE_PREFIX)(key)
				? (rawKey ?? key)
				: normalizeKey(key),
	)

/** Adds `key = "value"`, replacing the existing clauses for the same key. */
export const appendWhereFilter = (where: string, key: string, value: string): string => {
	const clause = `${key} = ${quoteWhereValue(value)}`
	const added = equalityKeysOf(clause)
	const parts = splitWhereClause(where)
	const isSameKey = (part: string) => Arr.some(equalityKeysOf(part), (other) => Arr.contains(added, other))
	return Arr.join(
		Arr.some(parts, isSameKey)
			? Arr.dedupe(Arr.map(parts, (part) => (isSameKey(part) ? clause : part)))
			: Arr.append(parts, clause),
		" AND ",
	)
}
