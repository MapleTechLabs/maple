// What a timeseries tile may draw over its plot, read off the request the tile planned: the one
// service its queries are scoped to (deploy markers) and its one metric query (exemplars).
import { normalizeKey, type ParsedClause, parseWhereClause } from "@maple/domain/where-clause"
import { parseWarehouseDateTime } from "@maple/query-client"
import { QueryBuilderQueryDraftSchema } from "@maple/query-model"
import { QUERY_RESULT_ENDPOINTS } from "@maple/widgets/dashboard"
import { Array as Arr, DateTime, Number as Num, Option, Order, Schema, String as Str } from "effect"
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
const encodeJson = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))

/** The request's params when it is a query-builder timeseries; the variables are already resolved. */
const timeseriesOf = (request: Request): Option.Option<TimeseriesParams> =>
	request.endpoint === QUERY_RESULT_ENDPOINTS.timeseries ? decodeTimeseries(request.params) : Option.none()

type Query = TimeseriesParams["queries"][number]

const SERVICE_KEY = "service.name"
const ENVIRONMENT_KEY = "deployment.environment"

const RESOURCE_PREFIX = "resource."

type KeyReading = Readonly<{ key: string; isExact: boolean; isResource: boolean }>

/**
 * The key a clause filters. The builder reads `resource.<key>` as that exact attribute, so an alias
 * under the prefix (`resource.service`, `resource.env`) is some other attribute: not exact.
 */
const readingOf = (raw: string): KeyReading => {
	const key = Str.toLowerCase(Str.trim(raw))
	if (!Str.startsWith(RESOURCE_PREFIX)(key)) {
		return { key: normalizeKey(key), isExact: true, isResource: false }
	}
	const attribute = Str.slice(RESOURCE_PREFIX.length)(key)
	return { key: normalizeKey(attribute), isExact: normalizeKey(attribute) === attribute, isResource: true }
}

const clauseReading = (clause: ParsedClause): KeyReading => readingOf(clause.rawKey ?? clause.key)

const names = (key: string) => (clause: ParsedClause) => clauseReading(clause).key === key

/**
 * Whether a source's read narrows by the key written this way. Logs ignore a bare environment, and
 * product events read `resource.<key>` as a `track()` prop and have no environment at all.
 */
const sourceReads = (source: string, key: string, isResource: boolean): boolean =>
	source === "traces" || source === "metrics"
		? true
		: source === "logs"
			? key === SERVICE_KEY || isResource
			: key === SERVICE_KEY && !isResource

/** A clause that names the key in a way the markers cannot follow: a `resource.` alias, or one the source does not read. */
const blurs = (key: string, source: string) => (clause: ParsedClause) => {
	const reading = clauseReading(clause)
	return reading.key === key && (!reading.isExact || !sourceReads(source, key, reading.isResource))
}

const equals = (clause: ParsedClause): boolean => clause.operator === "=" && clause.value !== ""

/** What a where clause says about one key: nothing, the values it narrows to, or something else. */
type Narrowing = Readonly<{ _tag: "Open" } | { _tag: "Value"; value: string } | { _tag: "Other" }>

/**
 * One `key = value` clause pins the key. An OR group that names it reads as `Other`: the engine
 * lowers groups for some keys only, so the lines may not be narrowed the way the group reads.
 */
const narrowingOf = (query: Query, key: string): Narrowing => {
	const { clauses, groups } = parseWhereClause(query.whereClause ?? "", { orGroups: true })
	if (Arr.some([...clauses, ...Arr.flatten(groups)], blurs(key, query.dataSource))) return { _tag: "Other" }
	const direct = Arr.filter(clauses, names(key))
	const isGrouped = Arr.some(groups, (group) => Arr.some(group, names(key)))
	if (direct.length === 0 && !isGrouped) return { _tag: "Open" }
	const [only] = direct
	return direct.length === 1 && !isGrouped && only !== undefined && equals(only)
		? { _tag: "Value", value: only.value }
		: { _tag: "Other" }
}

/** The one narrowing every query agrees on, else `Other`. */
const agreed = (narrowings: ReadonlyArray<Narrowing>): Narrowing => {
	const [first] = narrowings
	if (first === undefined) return { _tag: "Other" }
	return Arr.every(
		narrowings,
		(other) =>
			other._tag === first._tag &&
			(other._tag !== "Value" || first._tag !== "Value" || other.value === first.value),
	)
		? first
		: { _tag: "Other" }
}

export type DeployScope = Readonly<{
	serviceName: string
	/** The environment every query pins; empty when none does. */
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
		const service = agreed(Arr.map(running, (query) => narrowingOf(query, SERVICE_KEY)))
		const environment = agreed(Arr.map(running, (query) => narrowingOf(query, ENVIRONMENT_KEY)))
		return service._tag !== "Value" || environment._tag === "Other"
			? Option.none()
			: Option.some({
					serviceName: service.value,
					environments: environment._tag === "Value" ? [environment.value] : [],
					startTime: params.startTime,
					endTime: params.endTime,
				})
	})

/** What a kept deploy answer is for: the same service and environment read the same markers. */
export const deployIdentityOf = (request: Request): Option.Option<string> =>
	Option.flatMap(deployScopeOf(request), (scope) => encodeJson([scope.serviceName, scope.environments]))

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
 * observation does (`exemplarsFitChart`), on a linear line or unstacked area with no formula. A
 * grouped query keeps its dots, as on the metric page: they are the samples behind all its lines.
 */
export const exemplarQueryOf = <Q extends DraftLike>(
	queries: ReadonlyArray<Q>,
	chart: ExemplarChart,
): Option.Option<Q> => {
	const drawn = Arr.filter(queries, (query) => query.enabled !== false && query.hidden !== true)
	const [only] = drawn
	return (chart.category === "line" || chart.category === "area") &&
		// Only an area stacks (`tiles-chart`); a line ignores the flag.
		!(chart.category === "area" && chart.stacked) &&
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
									...Option.match(Option.fromUndefinedOr(params.maxDataPoints), {
										onNone: () => undefined,
										onSome: (maxDataPoints) => ({ maxDataPoints }),
									}),
								}),
				),
			)

/** What a kept exemplar answer is for: the same query at the same width reads the same dots. */
export const exemplarIdentityOf = (
	widget: ExemplarWidget,
	category: string | undefined,
	request: Request,
): Option.Option<string> =>
	Option.flatMap(exemplarScopeOf(widget, category, request), (scope) =>
		encodeJson([scope.query, scope.maxDataPoints ?? null]),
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
	const [first] = grid
	if (first === undefined) return []
	// The smallest gap is the chart's interval even when its first buckets straddle an empty one;
	// the planned interval is resolved by the read and is not on the tile.
	const gaps = Arr.filter(
		Arr.zipWith(grid, Arr.drop(grid, 1), (left, right) => Num.subtract(right, left)),
		(gap) => gap > 0,
	)
	const width = Arr.isReadonlyArrayNonEmpty(gaps)
		? Num.ReducerMin.combineAll(gaps)
		: Number.POSITIVE_INFINITY
	return Arr.flatMap(deploys, (deploy) => {
		const ms = parseWarehouseDateTime(deploy.firstSeen)
		if (!Number.isFinite(ms)) return []
		const steps =
			Number.isFinite(width) && width > 0
				? Math.floor(Num.divideUnsafe(Num.subtract(ms, first), width))
				: 0
		return [
			{
				bucket: iso(Number.isFinite(width) ? Num.sum(first, Num.multiply(steps, width)) : first),
				commitSha: deploy.commitSha,
				count: deploy.spanCount,
				errorCount: deploy.errorCount,
			},
		]
	})
}
