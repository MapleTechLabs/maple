// What a timeseries tile may draw over its plot, read off the request the tile planned: the one
// service its queries are scoped to (deploy markers) and its one metric query (exemplars).
import { normalizeKey, type ParsedClause, parseWhereClause } from "@maple/domain/where-clause"
import { parseWarehouseDateTime } from "@maple/query-client"
import { QueryBuilderQueryDraftSchema } from "@maple/query-model"
import { QUERY_RESULT_ENDPOINTS } from "@maple/widgets/dashboard"
import { Array as Arr, DateTime, Option, Order, Schema } from "effect"
import type { Release } from "../../../kit/service-metrics/points"
import { exemplarsFitChart } from "../../metrics/exemplars"

type Request = Readonly<{ endpoint: string; params: Readonly<Record<string, unknown>> }>

const TimeseriesParams = Schema.Struct({
	startTime: Schema.String,
	endTime: Schema.String,
	queries: Schema.Array(QueryBuilderQueryDraftSchema),
	formulas: Schema.optional(Schema.Array(Schema.Unknown)),
	maxDataPoints: Schema.optional(Schema.Number),
})
type TimeseriesParams = typeof TimeseriesParams.Type

const decodeTimeseries = Schema.decodeUnknownOption(TimeseriesParams)

/** The request's params when it is a query-builder timeseries; the variables are already resolved. */
const timeseriesOf = (request: Request): Option.Option<TimeseriesParams> =>
	request.endpoint === QUERY_RESULT_ENDPOINTS.timeseries ? decodeTimeseries(request.params) : Option.none()

type Query = TimeseriesParams["queries"][number]

const SERVICE_KEY = "service.name"
const ENVIRONMENT_KEY = "deployment.environment"

const names = (key: string) => (clause: ParsedClause) => normalizeKey(clause.rawKey ?? clause.key) === key

const equals = (clause: ParsedClause): boolean => clause.operator === "=" && clause.value !== ""

/** What a where clause says about one key: nothing, the values it narrows to, or something else. */
type Narrowing = Readonly<
	{ _tag: "Open" } | { _tag: "Values"; values: ReadonlyArray<string> } | { _tag: "Other" }
>

const narrowingOf = (whereClause: string, key: string): Narrowing => {
	const { clauses, groups } = parseWhereClause(whereClause, { orGroups: true })
	const direct = Arr.filter(clauses, names(key))
	const grouped = Arr.filter(groups, (group) => Arr.some(group, names(key)))
	if (direct.length === 0 && grouped.length === 0) return { _tag: "Open" }
	const [only] = direct
	if (direct.length === 1 && grouped.length === 0 && only !== undefined && equals(only))
		return { _tag: "Values", values: [only.value] }
	const [group] = grouped
	// `(env = a OR env = b)`: every member names the key with `=`.
	return direct.length === 0 &&
		grouped.length === 1 &&
		group !== undefined &&
		Arr.every(group, (clause) => names(key)(clause) && equals(clause))
		? { _tag: "Values", values: Arr.dedupe(Arr.map(group, (clause) => clause.value)) }
		: { _tag: "Other" }
}

const sameValues = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean =>
	a.length === b.length && Arr.every(a, (value) => Arr.contains(b, value))

/** The one narrowing every query agrees on, else `Other`. */
const agreed = (narrowings: ReadonlyArray<Narrowing>): Narrowing => {
	const [first] = narrowings
	if (first === undefined) return { _tag: "Other" }
	return Arr.every(
		narrowings,
		(other) =>
			other._tag === first._tag &&
			(other._tag !== "Values" || first._tag !== "Values" || sameValues(other.values, first.values)),
	)
		? first
		: { _tag: "Other" }
}

export type DeployScope = Readonly<{
	serviceName: string
	/** The environments every query pins; empty when none does. */
	environments: ReadonlyArray<string>
	startTime: string
	endTime: string
}>

/**
 * The service whose deploys the tile marks: every query that runs pins `service.name` to the same
 * one value. Queries that differ on environment, or filter it some other way, mark nothing: the
 * markers would name deploys the lines do not show.
 */
export const deployScopeOf = (request: Request): Option.Option<DeployScope> =>
	Option.flatMap(timeseriesOf(request), (params) => {
		const running = Arr.filter(params.queries, (query) => query.enabled !== false)
		const where = (query: Query) => query.whereClause ?? ""
		const service = agreed(Arr.map(running, (query) => narrowingOf(where(query), SERVICE_KEY)))
		const environment = agreed(Arr.map(running, (query) => narrowingOf(where(query), ENVIRONMENT_KEY)))
		const [serviceName] = service._tag === "Values" ? service.values : []
		return service._tag !== "Values" ||
			service.values.length !== 1 ||
			serviceName === undefined ||
			environment._tag === "Other"
			? Option.none()
			: Option.some({
					serviceName,
					environments: environment._tag === "Values" ? environment.values : [],
					startTime: params.startTime,
					endTime: params.endTime,
				})
	})

type DraftLike = Readonly<{
	enabled?: boolean | undefined
	hidden?: boolean | undefined
	dataSource: string
	aggregation: string
	metricName?: string | undefined
	metricType?: string | undefined
}>

type ExemplarChart = Readonly<{
	/** `line`, `area`, `bar`, ... (`chartCategoryOf`). */
	category: string | undefined
	stacked: boolean
	logScale: boolean
	formulaCount: number
}>

/**
 * The query whose exemplars fit the chart: the only one drawn, a metric whose line reads as one
 * observation does (`exemplarsFitChart`), on a linear, unstacked line or area with no formula.
 */
export const exemplarQueryOf = <Q extends DraftLike>(
	queries: ReadonlyArray<Q>,
	chart: ExemplarChart,
): Option.Option<Q> => {
	const drawn = Arr.filter(queries, (query) => query.enabled !== false && query.hidden !== true)
	const [only] = drawn
	return (chart.category === "line" || chart.category === "area") &&
		!chart.stacked &&
		!chart.logScale &&
		chart.formulaCount === 0 &&
		drawn.length === 1 &&
		only !== undefined &&
		only.dataSource === "metrics" &&
		(only.metricName ?? "") !== "" &&
		exemplarsFitChart(only.aggregation, only.metricType ?? "")
		? Option.some(only)
		: Option.none()
}

type MetricsQuery = Extract<Query, { dataSource: "metrics" }>

export type ExemplarScope = Readonly<{
	startTime: string
	endTime: string
	query: MetricsQuery
	maxDataPoints?: number
}>

type ExemplarWidget = Readonly<{
	display: Readonly<{
		chartPresentation?: Readonly<{ exemplars?: boolean | undefined }> | undefined
		stacked?: boolean | undefined
		yAxis?: Readonly<{ logScale?: boolean | undefined }> | undefined
	}>
}>

/** The exemplars a tile reads: it asked for them (`chartPresentation.exemplars`) and its query fits. */
export const exemplarScopeOf = (
	widget: ExemplarWidget,
	category: string | undefined,
	request: Request,
): Option.Option<ExemplarScope> =>
	widget.display.chartPresentation?.exemplars !== true
		? Option.none()
		: Option.flatMap(timeseriesOf(request), (params) =>
				Option.flatMap(
					exemplarQueryOf(params.queries, {
						category,
						stacked: widget.display.stacked === true,
						logScale: widget.display.yAxis?.logScale === true,
						formulaCount: params.formulas?.length ?? 0,
					}),
					(query) =>
						query.dataSource !== "metrics"
							? Option.none()
							: Option.some({
									startTime: params.startTime,
									endTime: params.endTime,
									query,
									...(params.maxDataPoints === undefined
										? undefined
										: { maxDataPoints: params.maxDataPoints }),
								}),
				),
			)

type Deploy = Readonly<{ commitSha: string; firstSeen: string; spanCount: number; errorCount: number }>

const iso = (ms: number): string => DateTime.formatIso(DateTime.makeUnsafe(ms))

/**
 * The deploys as the marker builder's timeline: each commit at the chart bucket that first saw it.
 * Floored to the chart's own buckets, so the versions already serving when the window opens share
 * its first bucket and read as the baseline, not as deploys.
 */
export const releasePoints = (
	deploys: ReadonlyArray<Deploy>,
	chartBuckets: ReadonlyArray<string>,
): ReadonlyArray<Release> => {
	const grid = Arr.sort(
		Arr.filter(Arr.map(chartBuckets, parseWarehouseDateTime), (ms) => Number.isFinite(ms)),
		Order.Number,
	)
	const [first, second] = grid
	if (first === undefined) return []
	const width = second === undefined ? Number.POSITIVE_INFINITY : second - first
	return Arr.flatMap(deploys, (deploy) => {
		const ms = parseWarehouseDateTime(deploy.firstSeen)
		if (!Number.isFinite(ms)) return []
		const steps = Number.isFinite(width) && width > 0 ? Math.floor((ms - first) / width) : 0
		return [
			{
				bucket: iso(Number.isFinite(width) ? first + steps * width : first),
				commitSha: deploy.commitSha,
				count: deploy.spanCount,
				errorCount: deploy.errorCount,
			},
		]
	})
}
