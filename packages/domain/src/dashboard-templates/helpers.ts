import { Array as Arr, Option, Schema, String as Str } from "effect"
import { METRICS_PERCENTILES } from "@maple/domain/query-engine"
import {
	DashboardTemplateId,
	DashboardTemplateParameterKey,
	PortableDashboardDocument,
} from "@maple/domain/http"
import type {
	QueryBuilderDataSource,
	QueryBuilderFormulaPayload,
	QueryBuilderMetricType,
	QueryBuilderQueryDraftPayload,
	QueryBuilderSpaceAggregation,
} from "@maple/query-model"
import { makeQueryDataSource } from "@maple/widgets/dashboard"
import type { TemplateParameterValues, WidgetDef } from "./types"

/** The display half of a widget, so the shared chart presets are literal-typed. */
type WidgetDisplay = WidgetDef["display"]

export const templateId = (value: string): DashboardTemplateId =>
	Schema.decodeSync(DashboardTemplateId)(value)

export const paramKey = (value: string): DashboardTemplateParameterKey =>
	Schema.decodeSync(DashboardTemplateParameterKey)(value)

const decodePortableDashboard = Schema.decodeUnknownSync(PortableDashboardDocument)

export function makeQueryDraft(opts: {
	id: string
	name: string
	dataSource: QueryBuilderDataSource
	aggregation: string
	whereClause?: string
	groupBy?: string[]
	metricName?: string
	metricType?: QueryBuilderMetricType
	isMonotonic?: boolean
	/** Metrics only: how the series of a group combine. Absent keeps the aggregation's default. */
	spaceAggregation?: QueryBuilderSpaceAggregation
	/** The name the query's series draw under, where the query name would not say enough. */
	legend?: string
}): QueryBuilderQueryDraftPayload {
	const legend = opts.legend ?? ""
	const base = {
		id: opts.id,
		name: opts.name,
		enabled: true,
		whereClause: opts.whereClause ?? "",
		aggregation: opts.aggregation,
		stepInterval: "",
		orderByDirection: "desc",
		addOns: {
			groupBy: (opts.groupBy?.length ?? 0) > 0,
			having: false,
			orderBy: false,
			limit: false,
			legend: legend !== "",
		},
		groupBy: opts.groupBy ?? [],
		having: "",
		orderBy: "",
		limit: "",
		legend,
	} as const satisfies Omit<QueryBuilderQueryDraftPayload, "dataSource">

	if (opts.dataSource === "metrics") {
		return {
			...base,
			dataSource: "metrics",
			signalSource: "default",
			metricName: opts.metricName ?? "",
			metricType: opts.metricType ?? "gauge",
			isMonotonic: opts.isMonotonic ?? false,
			...Option.match(Option.fromUndefinedOr(opts.spaceAggregation), {
				onNone: () => undefined,
				onSome: (spaceAggregation) => ({ spaceAggregation }),
			}),
		}
	}
	return { ...base, dataSource: opts.dataSource }
}

export function makeQueryBuilderTimeseriesDataSource(
	queries: QueryBuilderQueryDraftPayload[],
	formulas: QueryBuilderFormulaPayload[] = [],
) {
	return makeQueryDataSource({
		resultShape: "timeseries",
		queries,
		formulas,
		comparison: { mode: "none", includePercentChange: true },
	})
}

export function makeQueryBuilderBreakdownDataSource(queries: QueryBuilderQueryDraftPayload[]) {
	return makeQueryDataSource({ resultShape: "breakdown", queries })
}

// `seriesStats` (the Min/Max/Mean/Last table) is opt-in and costs up to 45% of a
// widget's height. Every preset states it outright rather than leaning on the
// default, so an exported dashboard renders the same wherever it is imported.
// It earns that space only where the answer is a number: line charts here are
// levels (heap, latency, lag, utilization). Area and bar are stacked rates and
// breakdowns read for shape and composition, where per-series stats under a
// cumulative plot duplicate the tooltip at best and mislead at worst (`Last` of a
// bucketed rate is the partial trailing bucket) — those get the compact legend.
// `showPoints` is likewise stated rather than defaulted. Templates chart whole
// fleets, so a single series with an isolated spike would otherwise trip the
// sparse-data heuristic and stipple every dense series in the same chart with
// point markers. Hovering still gives the active dot, and a reader who wants
// permanent points can turn them back on per widget.
export const CHART_DISPLAY_AREA: WidgetDisplay = {
	chartId: "query-builder-area",
	chartPresentation: { legend: "visible", seriesStats: false, showPoints: false },
	stacked: true,
	curveType: "monotone",
}

export const CHART_DISPLAY_LINE: WidgetDisplay = {
	chartId: "query-builder-line",
	chartPresentation: { legend: "visible", seriesStats: true, showPoints: false },
	stacked: false,
	curveType: "monotone",
}

// Bar is for counted events that are sparse and bursty — restarts, deadlocks,
// evictions, slow queries, dropped messages. A stacked area over those draws a
// continuous ribbon between two isolated incidents and reads as sustained
// pressure; discrete bars read as "three restarts, at these three times".
export const CHART_DISPLAY_BAR: WidgetDisplay = {
	chartId: "query-builder-bar",
	chartPresentation: { legend: "visible", seriesStats: false, showPoints: false },
	stacked: true,
	curveType: "linear",
}

export function chartDisplayForMetric(aggregation: string): WidgetDisplay {
	if (["count", "error_rate", "rate", "increase"].includes(aggregation)) {
		return CHART_DISPLAY_AREA
	}
	if (
		[
			"avg_duration",
			"p50_duration",
			"p95_duration",
			"p99_duration",
			"apdex",
			"avg",
			"max",
			"min",
		].includes(aggregation) ||
		aggregation in METRICS_PERCENTILES
	) {
		return CHART_DISPLAY_LINE
	}
	return CHART_DISPLAY_BAR
}

// Escape a user-supplied value before it is interpolated into a double-quoted
// metric where-clause literal, so a value containing `"` (or `\`) can't break
// out of the string. Metric where-clauses are ClickHouse-dialect string literals.
export function escapeMetricStringLiteral(value: string): string {
	return Str.replace(/[\\"]/g, "\\$&")(value)
}

export function serviceWhereClause(serviceName?: string): string {
	return serviceName ? `service.name = "${escapeMetricStringLiteral(serviceName)}"` : ""
}

export function combineWhere(...clauses: Array<string | undefined>): string {
	return Arr.join(
		Arr.filter(
			clauses,
			(clause): clause is string => clause !== undefined && Str.trim(clause).length > 0,
		),
		" AND ",
	)
}

export function metricsTimeseries(opts: {
	id: string
	name: string
	metricName: string
	metricType: QueryBuilderMetricType
	aggregation?: string
	whereClause?: string
	groupBy?: string[]
	isMonotonic?: boolean
	spaceAggregation?: QueryBuilderSpaceAggregation
}) {
	return makeQueryBuilderTimeseriesDataSource([
		makeQueryDraft({
			...opts,
			dataSource: "metrics",
			aggregation: opts.aggregation ?? "avg",
		}),
	])
}

/** One name a renamed metric arrives under, with what differs between the names. */
export interface MetricCandidate {
	metricName: string
	metricType: QueryBuilderMetricType
	aggregation?: string
	isMonotonic?: boolean
	spaceAggregation?: QueryBuilderSpaceAggregation
	whereClause?: string
}

// The query builder names a set's queries A, B, C: enough for a metric's few spellings.
const CANDIDATE_NAMES = ["A", "B", "C", "D"] as const

/**
 * A chart over a metric that instrumentation has renamed: one query per name, the current name
 * first. A query with no rows draws nothing, so the chart shows whichever name the org sends, and
 * each series is labelled with its metric name when two arrive. The names must share a unit.
 */
export function metricsTimeseriesAnyOf(opts: {
	id: string
	groupBy?: string[]
	candidates: ReadonlyArray<MetricCandidate>
}) {
	return makeQueryBuilderTimeseriesDataSource(
		Arr.map(Arr.zip(CANDIDATE_NAMES, opts.candidates), ([name, candidate]) =>
			makeQueryDraft({
				...candidate,
				id: `${opts.id}-${Str.toLowerCase(name)}`,
				name,
				legend: candidate.metricName,
				dataSource: "metrics",
				aggregation: candidate.aggregation ?? "avg",
				...Option.match(Option.fromUndefinedOr(opts.groupBy), {
					onNone: () => undefined,
					onSome: (groupBy) => ({ groupBy }),
				}),
			}),
		),
	)
}

/**
 * The metric names the widgets read, in widget order. A template gated on these is ready only
 * when one of its charts has something to draw, which a family prefix cannot promise.
 */
export const metricNamesRead = (widgets: ReadonlyArray<WidgetDef>): ReadonlyArray<string> =>
	Arr.dedupe(
		Arr.flatMap(widgets, (widget) =>
			widget.dataSource.kind === "query"
				? Arr.flatMap(widget.dataSource.queries, (query) =>
						query.dataSource === "metrics"
							? Arr.filter(
									Arr.fromOption(Option.fromUndefinedOr(query.metricName)),
									Str.isNonEmpty,
								)
							: [],
					)
				: [],
		),
	)

export function metricsBreakdown(opts: {
	id: string
	name: string
	metricName: string
	metricType: QueryBuilderMetricType
	aggregation?: string
	whereClause?: string
	groupBy: string[]
}) {
	return makeQueryBuilderBreakdownDataSource([
		makeQueryDraft({
			id: opts.id,
			name: opts.name,
			dataSource: "metrics",
			aggregation: opts.aggregation ?? "avg",
			whereClause: opts.whereClause ?? "",
			groupBy: opts.groupBy,
			metricName: opts.metricName,
			metricType: opts.metricType,
		}),
	])
}

export function buildPortableDashboard(opts: {
	name: string
	description?: string
	tags?: readonly string[]
	timeRange?: string
	widgets: WidgetDef[]
	sections?: PortableDashboardDocument["sections"]
	variables?: PortableDashboardDocument["variables"]
}): PortableDashboardDocument {
	return decodePortableDashboard({
		name: opts.name,
		...(opts.description && { description: opts.description }),
		...(opts.tags && opts.tags.length > 0 && { tags: opts.tags }),
		timeRange: { type: "relative", value: opts.timeRange ?? "1h" },
		widgets: opts.widgets,
		...(opts.sections && { sections: opts.sections }),
		...(opts.variables && { variables: opts.variables }),
	})
}

export function paramValue(values: TemplateParameterValues, key: string): string | undefined {
	return values[paramKey(key)]
}
