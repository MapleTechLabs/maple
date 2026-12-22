import {
	createQueryDraft,
	formatFiltersAsWhereClause,
	formulaLabel,
	queryLabel,
	type QueryBuilderMetricType,
} from "@maple/query-client/query-builder"
import {
	type QueryBuilderFormulaPayload,
	type QueryBuilderQueryDraftPayload,
	toQueryBuilderDataSource,
	toQueryBuilderMetricType,
} from "@maple/query-model"
import { METRICS_PERCENTILES } from "@maple/domain/query-engine"
import { widgetUnitFromOtel } from "@maple/views/lib/otel-units"
import { Number as Num, Option, Record as Rec, Schema, Array as Arr, String as Str } from "effect"
import { keepsMetricUnit } from "../../metrics/detail-derive"
import type { FormulaDraft, QueryDraft } from "./editor-state"

/** A stored draft with no group-by list groups by service. */
const groupByOf = (groupBy: ReadonlyArray<string> | undefined): Array<string> =>
	groupBy === undefined ? ["service.name"] : Arr.filter(groupBy, (item) => Str.trim(item).length > 0)

/** Every field filled from the stored draft or the defaults. */
const normalizeLoadedQuery = (raw: QueryBuilderQueryDraftPayload, index: number): QueryDraft => {
	// The template only supplies defaults; its random id is always replaced or discarded.
	const base = createQueryDraft(index)
	const source = toQueryBuilderDataSource(raw.dataSource) ?? base.dataSource
	const shared = {
		id: raw.id || base.id,
		name: raw.name || queryLabel(index),
		enabled: raw.enabled ?? base.enabled,
		hidden: raw.hidden ?? base.hidden,
		whereClause: raw.whereClause ?? base.whereClause,
		aggregation: raw.aggregation || base.aggregation,
		stepInterval: raw.stepInterval ?? base.stepInterval,
		orderByDirection: raw.orderByDirection ?? base.orderByDirection,
		addOns: {
			groupBy: raw.addOns?.groupBy ?? base.addOns.groupBy,
			having: raw.addOns?.having ?? base.addOns.having,
			orderBy: raw.addOns?.orderBy ?? base.addOns.orderBy,
			limit: raw.addOns?.limit ?? base.addOns.limit,
			legend: raw.addOns?.legend ?? base.addOns.legend,
		},
		groupBy: groupByOf(raw.groupBy),
		having: raw.having ?? base.having,
		orderBy: raw.orderBy ?? base.orderBy,
		limit: raw.limit ?? base.limit,
		legend: raw.legend ?? base.legend,
	}
	if (source === "metrics") {
		const metrics = raw.dataSource === "metrics" ? raw : undefined
		const metricType: QueryBuilderMetricType = toQueryBuilderMetricType(metrics?.metricType) ?? "gauge"
		return {
			...shared,
			dataSource: "metrics",
			signalSource: metrics?.signalSource === "meter" ? "meter" : "default",
			metricName: metrics?.metricName ?? "",
			metricType,
			isMonotonic: metrics?.isMonotonic ?? metrics?.metricType === "sum",
			...Option.match(Option.fromUndefinedOr(metrics?.spaceAggregation), {
				onNone: () => undefined,
				onSome: (spaceAggregation) => ({ spaceAggregation }),
			}),
		}
	}
	if (source === "logs") return { ...shared, dataSource: "logs" }
	if (source === "product_events") return { ...shared, dataSource: "product_events" }
	return { ...shared, dataSource: "traces" }
}

/** A stored draft without a where clause string is dropped. */
export const loadQueryDrafts = (set: {
	readonly queries: ReadonlyArray<QueryBuilderQueryDraftPayload>
	readonly formulas?: ReadonlyArray<QueryBuilderFormulaPayload> | undefined
}): { queries: ReadonlyArray<QueryDraft>; formulas: ReadonlyArray<FormulaDraft> } => ({
	queries: Arr.map(
		Arr.filter(
			set.queries,
			(query) => typeof query.id === "string" && typeof query.whereClause === "string",
		),
		normalizeLoadedQuery,
	),
	formulas: Arr.map(set.formulas ?? [], (formula, index) => ({
		...formula,
		name: formula.name || formulaLabel(index),
		hidden: formula.hidden ?? false,
	})),
})

/** The query letters a formula names, as the evaluator reads them: upper case. */
export const formulaLetters = (formulas: ReadonlyArray<FormulaDraft>): ReadonlyArray<string> =>
	Arr.dedupe(
		Arr.flatMap(formulas, (formula) =>
			Arr.map(
				Option.getOrElse(Str.match(/[A-Za-z][A-Za-z0-9_]*/g)(formula.expression), () => []),
				Str.toUpperCase,
			),
		),
	)

export const isVisibleQuery = (query: QueryDraft): boolean => query.enabled !== false && !query.hidden

export const hasActiveGroupBy = (query: QueryDraft): boolean =>
	query.addOns.groupBy &&
	Arr.some(query.groupBy, (g) => Str.trim(g) !== "" && Str.toLowerCase(Str.trim(g)) !== "none")

/** Each metric's declared OTel unit by picker value (`name::type`), as far as the editor has read them. */
export type MetricUnits = Readonly<Record<string, string>>

const NO_UNITS: MetricUnits = {}

type UnitQuery = Readonly<{
	dataSource: string
	aggregation: string
	metricName?: string | undefined
	metricType?: string | undefined
}>

/** The guess for a metric that reports no unit: what its name suggests. */
const guessMetricUnit = (query: UnitQuery): string | undefined => {
	const lower = Str.toLowerCase(query.metricName ?? "")
	if (/\b(error[._ -]?rate|percentage|percent)\b/.test(lower)) return "percent"
	if (/[._](seconds|s)$/.test(lower) || /\b(duration[._]seconds)\b/.test(lower)) return "duration_s"
	if (/\b(duration|latency|response[._]time)\b/.test(lower)) return "duration_ms"
	if (/\b(bytes|memory|size)\b/.test(lower)) return "bytes"
	// A metrics rate is already per second; `requests_per_sec` would divide it by the bucket again.
	return ["count", "sum", "avg", "min", "max", "latest", "rate", "increase"].includes(query.aggregation) ||
		query.aggregation in METRICS_PERCENTILES
		? "number"
		: undefined
}

/**
 * The unit the metric reports, as a widget unit. A count or a rate is no longer in that unit, and a
 * unit the picker cannot show (`MiBy`, `{request}`) has no widget unit: both read as plain numbers.
 */
const declaredMetricUnit = (query: UnitQuery, units: MetricUnits): Option.Option<string> =>
	Option.map(
		Option.filter(Rec.get(units, `${query.metricName ?? ""}::${query.metricType ?? ""}`), (unit) =>
			Str.isNonEmpty(Str.trim(unit)),
		),
		(unit) =>
			Option.getOrElse(
				Option.filter(Option.fromNullishOr(widgetUnitFromOtel(unit, query.metricName)), () =>
					keepsMetricUnit(query.aggregation),
				),
				() => "number",
			),
	)

/** A metrics query reads in the unit its metric reports; the name is only a guess for one that reports none. */
export const inferDisplayUnitForQuery = (
	query: UnitQuery,
	units: MetricUnits = NO_UNITS,
): string | undefined => {
	if (query.dataSource === "traces") {
		if (query.aggregation === "error_rate") return "percent"
		if (["avg_duration", "p50_duration", "p95_duration", "p99_duration"].includes(query.aggregation))
			return "duration_ms"
		return query.aggregation === "count" ? "number" : undefined
	}
	if (query.dataSource === "logs" || query.dataSource === "product_events") return "number"
	return Option.getOrElse(declaredMetricUnit(query, units), () => guessMetricUnit(query))
}

/** The unit every visible query agrees on, if any. */
export const inferDefaultUnitForQueries = (
	queries: ReadonlyArray<QueryDraft>,
	units: MetricUnits = NO_UNITS,
): string | undefined => {
	const inferred = Arr.map(Arr.filter(queries, isVisibleQuery), (query) =>
		inferDisplayUnitForQuery(query, units),
	)
	const [first] = inferred
	return first !== undefined && Arr.every(inferred, (unit) => unit === first) ? first : undefined
}

const TRACES_AGGREGATION_TITLES = new Map([
	["count", "Count of traces"],
	["avg_duration", "Avg duration"],
	["p50_duration", "P50 duration"],
	["p95_duration", "P95 duration"],
	["p99_duration", "P99 duration"],
	["error_rate", "Error rate"],
	["apdex", "Apdex"],
])

const PRODUCT_EVENTS_AGGREGATION_TITLES = new Map([
	["count", "Count of events"],
	["sessions", "Sessions with events"],
	["persons", "Persons with events"],
	["users", "Users with events"],
	["visitors", "Visitors with events"],
	["groups", "Groups with events"],
])

/** "Error rate by service.name" for a widget saved untitled. */
export const deriveDefaultWidgetTitle = (queries: ReadonlyArray<QueryDraft>): string => {
	const query = Option.getOrElse(Arr.findFirst(queries, isVisibleQuery), () => queries[0])
	if (query === undefined) return "Untitled"
	const groupBy = hasActiveGroupBy(query)
		? Arr.join(
				Arr.filter(
					Arr.map(query.groupBy, (g) => Str.trim(g)),
					(g) => g !== "" && Str.toLowerCase(g) !== "none",
				),
				", ",
			)
		: ""
	const bySuffix = groupBy === "" ? "" : ` by ${groupBy}`
	if (query.dataSource === "metrics") {
		const metric = Str.trim(query.metricName)
		return metric === "" ? "Metric" : `${query.aggregation} of ${metric}${bySuffix}`
	}
	if (query.dataSource === "logs") return `Count of logs${bySuffix}`
	if (query.dataSource === "product_events")
		return `${PRODUCT_EVENTS_AGGREGATION_TITLES.get(query.aggregation) ?? query.aggregation}${bySuffix}`
	const base = TRACES_AGGREGATION_TITLES.get(query.aggregation) ?? `${query.aggregation} of traces`
	return `${base}${bySuffix}`
}

const uniqueName = (taken: ReadonlyArray<string>, base: string): string => {
	if (!taken.includes(base)) return base
	const suffix = Option.getOrElse(
		Arr.findFirst(
			Array.from({ length: Num.increment(taken.length) }, (_, index) => Num.sum(index, 2)),
			(candidate) => !taken.includes(`${base} (${candidate})`),
		),
		() => Num.sum(taken.length, 2),
	)
	return `${base} (${suffix})`
}

/** The enabled, visible series a stat can reduce, named as the chart names them. */
export const toSeriesFieldOptions = (
	state: Readonly<{ queries: ReadonlyArray<QueryDraft>; formulas: ReadonlyArray<FormulaDraft> }>,
): ReadonlyArray<string> =>
	Arr.reduce<string, ReadonlyArray<string>>(
		Arr.map(
			[
				...Arr.filter(state.queries, isVisibleQuery),
				...Arr.filter(state.formulas, (formula) => !formula.hidden),
			],
			(entry) => Str.trim(entry.legend) || entry.name,
		),
		[],
		(options, base) => [...options, uniqueName(options, base)],
	)

/** A pre-query-builder widget's route params, the fields `legacyQueryDraft` reads. */
const LegacyParams = Schema.Struct({
	source: Schema.optional(Schema.Unknown),
	metric: Schema.optional(Schema.Unknown),
	bucketSeconds: Schema.optional(Schema.Unknown),
	groupBy: Schema.optional(Schema.Unknown),
	filters: Schema.optional(
		Schema.Struct({
			metricName: Schema.optional(Schema.Unknown),
			metricType: Schema.optional(Schema.Unknown),
		}),
	),
})
const decodeLegacyParams = Schema.decodeUnknownOption(LegacyParams)
const NO_PARAMS: typeof LegacyParams.Type = {}

/** Query A read out of a route widget's params (`custom_timeseries` and friends). */
export const legacyQueryDraft = (raw: Readonly<Record<string, unknown>>): QueryDraft => {
	const params = Option.getOrElse(decodeLegacyParams(raw), () => NO_PARAMS)
	const fallback = createQueryDraft(0)
	const groupBy = Arr.isArray(params.groupBy)
		? Arr.filter(
				params.groupBy,
				(item): item is string => typeof item === "string" && Str.trim(item).length > 0,
			)
		: ["service.name"]
	const base = {
		...fallback,
		whereClause: formatFiltersAsWhereClause({ ...raw }),
		// No metric reads as a count, never the new-query default (error rate).
		aggregation: typeof params.metric === "string" ? params.metric : "count",
		stepInterval:
			typeof params.bucketSeconds === "number" ? String(params.bucketSeconds) : fallback.stepInterval,
		addOns: { ...fallback.addOns, groupBy: Arr.isArray(params.groupBy) && params.groupBy.length > 0 },
		groupBy,
	}
	if (params.source === "metrics") {
		const metricName = params.filters?.metricName
		return {
			...base,
			dataSource: "metrics",
			signalSource: "default",
			metricName: typeof metricName === "string" ? metricName : "",
			metricType: toQueryBuilderMetricType(params.filters?.metricType) ?? "gauge",
			isMonotonic: false,
		}
	}
	return params.source === "logs" ? { ...base, dataSource: "logs" } : { ...base, dataSource: "traces" }
}

/** Hidden queries and formulas, by their legend or name. */
export const hiddenSeriesBaseNames = (
	queries: ReadonlyArray<QueryDraft>,
	formulas: ReadonlyArray<FormulaDraft>,
): Array<string> => [
	...new Set(
		Arr.map(
			Arr.filter([...queries, ...formulas], (entry) => entry.hidden),
			(entry) => Str.trim(entry.legend) || entry.name,
		),
	),
]
