import {
	QUERY_BUILDER_METRIC_TYPES,
	type QueryBuilderMetricType,
	toQueryBuilderMetricType,
} from "@maple/query-model"
import { getMetricAttributeKeys, listMetrics } from "@maple/web-data/warehouse/metrics"
import { Effect, Schema, Array as Arr, Record as Rec, String as Str, Option } from "effect"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { QueryChange } from "./change"
import type { MetricKeys } from "./metrics-body"

// The metric picker's reads, shared by every host of a metrics `QueryPanel`: one page of the
// org's metrics for what was searched, and each picked metric's own keys.

/** The temporalities a metric reported with; none when the catalog names none. */
export const MetricTemporalitiesSchema = Schema.Array(Schema.Literals(["delta", "cumulative"]))

/** One metric picker entry: `name::type`, its label, whether a sum is monotonic, its temporalities and its declared unit. */
export const MetricOptionSchema = Schema.Struct({
	value: Schema.String,
	label: Schema.String,
	isMonotonic: Schema.Boolean,
	/** Every temporality a service reported the metric with over the last 24 h; absent when not read. */
	temporalities: Schema.optional(MetricTemporalitiesSchema),
	/** The OTel unit the metric reports (`By`, `s`, `{request}`); empty when it reports none. */
	unit: Schema.String,
})

export type MetricOption = typeof MetricOptionSchema.Type

/** One `listMetrics` page: the picker's options and every row's service (`metricServices`). */
export const MetricPageSchema = Schema.Struct({
	options: Schema.Array(MetricOptionSchema),
	services: Schema.Array(Schema.String),
})

export type MetricPage = typeof MetricPageSchema.Type

export type MetricRef = Readonly<{ metricName: string; metricType: QueryBuilderMetricType }>

/** A metric's picker value and the key its fetched keys are kept under. */
export const metricValueOf = (metric: MetricRef): string => `${metric.metricName}::${metric.metricType}`

type CatalogRow = Readonly<{ metricName: string; metricType: string; metricUnit: string }>

type TemporalityRow = Readonly<{
	metricName: string
	metricType: string
	temporalities: typeof MetricTemporalitiesSchema.Type
}>

/**
 * Every temporality each metric reported with, by `name::type`: the catalog holds one row per
 * service, and two services may report one metric differently.
 */
export const reportedTemporalities = (
	rows: ReadonlyArray<TemporalityRow>,
): Readonly<Record<string, typeof MetricTemporalitiesSchema.Type>> =>
	Arr.reduce(rows, Rec.empty<string, typeof MetricTemporalitiesSchema.Type>(), (byMetric, row) => {
		const value = `${row.metricName}::${row.metricType}`
		const known = Option.getOrElse(Rec.get(byMetric, value), () => [])
		return Rec.set(byMetric, value, Arr.dedupe([...known, ...row.temporalities]))
	})

/** The picker's page, in catalog rows: one per metric and service, newest first. */
const METRIC_PAGE_ROWS = 100

/**
 * `reportedTemporalities` of one catalog page. A full page may have cut a metric's other services,
 * so it names none: one cut delta row would make a mixed counter read as running totals only.
 */
export const pageTemporalities = (
	rows: ReadonlyArray<TemporalityRow>,
	pageRows: number = METRIC_PAGE_ROWS,
): Readonly<Record<string, typeof MetricTemporalitiesSchema.Type>> =>
	rows.length >= pageRows ? Rec.empty() : reportedTemporalities(rows)

/**
 * The unit each metric declares, by `name::type`. The catalog holds one row per service and a
 * service may report none, so the first row that names a unit speaks for the metric.
 */
export const declaredUnits = (rows: ReadonlyArray<CatalogRow>): Readonly<Record<string, string>> =>
	Arr.reduce(rows, Rec.empty<string, string>(), (units, row) => {
		const value = `${row.metricName}::${row.metricType}`
		return Str.isEmpty(Str.trim(row.metricUnit)) || Rec.has(units, value)
			? units
			: Rec.set(units, value, row.metricUnit)
	})

/** One page of 100 metrics for the search, reduced to picker options. */
export const listMetricOptions = (search: string) =>
	listMetrics({ data: { limit: METRIC_PAGE_ROWS, ...(search === "" ? undefined : { search }) } }).pipe(
		Effect.mapBoth({
			onSuccess: (response): MetricPage => {
				const units = declaredUnits(response.data)
				const temporalities = pageTemporalities(response.data)
				return {
					options: Arr.dedupeWith(
						Arr.map(
							Arr.filter(
								response.data,
								(row) => toQueryBuilderMetricType(row.metricType) !== null,
							),
							(row) => {
								const value = `${row.metricName}::${row.metricType}`
								return {
									value,
									label: `${row.metricName} (${row.metricType})`,
									isMonotonic: row.isMonotonic,
									temporalities: Option.getOrElse(Rec.get(temporalities, value), () => []),
									unit: Option.getOrElse(Rec.get(units, value), () => ""),
								}
							},
						),
						(option: MetricOption, other: MetricOption) => option.value === other.value,
					),
					// Trimmed, non-empty, each once.
					services: Arr.dedupeWith(
						Arr.filter(
							Arr.map(response.data, (row) => Str.trim(row.serviceName)),
							(name) => name !== "",
						),
						(name, other) => name === other,
					),
				}
			},
			onFailure: toLoadFailure,
		}),
	)

/** The metric's data-point and resource keys over the last 24 h, read together. */
export const readMetricKeys = ({ metricName, metricType }: MetricRef) =>
	Effect.all(
		{
			attributes: getMetricAttributeKeys({ data: { metricName, metricType } }),
			// Resource keys only add to the picker: their failure must not empty the label keys too.
			resources: getMetricAttributeKeys({ data: { metricName, metricType, scope: "resource" } }).pipe(
				Effect.orElseSucceed(() => ({ data: [] })),
			),
		},
		{ concurrency: 2 },
	).pipe(
		Effect.mapBoth({
			onSuccess: ({ attributes, resources }): MetricKeys => ({
				attributes: Arr.map(attributes.data, (row) => row.attributeKey),
				resources: Arr.map(resources.data, (row) => row.attributeKey),
			}),
			onFailure: toLoadFailure,
		}),
	)

/** Each metric's declared OTel unit by picker value (`name::type`); a metric that reports none is left out. */
export const metricUnitsOf = (options: ReadonlyArray<MetricOption>): Readonly<Record<string, string>> =>
	Rec.fromEntries(
		Arr.map(
			Arr.filter(options, (option) => Str.isNonEmpty(Str.trim(option.unit))),
			(option) => [option.value, option.unit] as const,
		),
	)

/**
 * The unit the metric's catalog rows declare, or none: the picker's page may not hold a saved
 * widget's metric. Read by exact name, so a short name is not crowded out by the names containing it.
 */
export const readMetricUnit = (metric: MetricRef) =>
	listMetrics({
		data: { limit: 1000, exactName: metric.metricName, metricType: metric.metricType },
	}).pipe(
		Effect.mapBoth({
			onSuccess: (response) => Rec.get(declaredUnits(response.data), metricValueOf(metric)),
			onFailure: toLoadFailure,
		}),
	)

/** `parseMetricSelection`: `name::type` back into the metric it names. */
export const pickedMetric = (value: string, options: ReadonlyArray<MetricOption>): QueryChange | null => {
	const [metricName, rawType = ""] = Str.split("::")(value)
	const foundType = Arr.findFirst(QUERY_BUILDER_METRIC_TYPES, (type) => type === rawType)
	if (metricName === "" || Option.isNone(foundType)) return null
	const metricType = foundType.value
	const picked = Arr.findFirst(options, (option) => option.value === value)
	const isMonotonic = picked.pipe(
		Option.flatMapNullishOr((found) => found.isMonotonic),
		Option.getOrElse(() => metricType === "sum"),
	)
	const temporalities = Option.getOrUndefined(
		Option.flatMapNullishOr(picked, (found) => found.temporalities),
	)
	return QueryChange.SetMetric({ metricName, metricType, isMonotonic, temporalities })
}
