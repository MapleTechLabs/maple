import type { QueryBuilderQueryDraftPayload } from "@maple/query-model"
import {
	MAX_METRICS_GROUP_BY_KEYS,
	METRICS_PERCENTILES,
	type MetricsMetric,
	type ProductEventsMetric,
	type QuerySpec,
	TRACES_NUMERIC_AGGREGATION_FNS,
	TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH,
	type TracesMetric,
	type TracesNumericAggregationFn,
} from "@maple/domain/query-engine"
import {
	attributeOfFilterKey,
	normalizeKey,
	parseBoolean,
	parseNumber,
	parseWhereClause,
	quoteWhereValue,
	spanAttributeFilterKey,
	spanFieldOf,
	splitCsv,
} from "@maple/domain/where-clause"
import { Number as Num, Match, Array as Arr, Record as Rec, String as Str, Option, Result } from "effect"

export * from "./where-key-rules"

export type {
	QueryBuilderDataSource,
	QueryBuilderMetricType,
	QueryBuilderSignalSource,
} from "@maple/query-model"
import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import type {
	QueryBuilderDataSource,
	QueryBuilderFormulaPayload,
	QueryBuilderMetricType,
	QueryBuilderSignalSource,
} from "@maple/query-model"

export type QueryBuilderAddOnKey = "groupBy" | "having" | "orderBy" | "limit" | "legend"

/**
 * EDITOR state, not the stored payload.
 *
 * Every field is required here and `Schema.optional` in
 * `QueryBuilderQueryDraftSchema` (`@maple/query-model`), and that difference is
 * the point: the builder always holds a fully-populated draft — an empty
 * where-clause is `""`, not absent — while a stored or wire draft omits what the
 * user never set. Collapsing this into the schema's inferred type would make
 * `query.whereClause` possibly-undefined at every read in the builder to buy
 * nothing.
 *
 * `normalizeRuleQueryDraft` / `toInitialState` are the boundary that fills a
 * payload out into this shape.
 */
interface QueryBuilderQueryDraftBase {
	id: string
	name: string
	enabled: boolean
	hidden: boolean
	whereClause: string
	aggregation: string
	stepInterval: string
	orderByDirection: "desc" | "asc"
	addOns: Record<QueryBuilderAddOnKey, boolean>
	groupBy: string[]
	having: string
	orderBy: string
	limit: string
	legend: string
}

export interface TracesQueryDraft extends QueryBuilderQueryDraftBase {
	dataSource: "traces"
}

export interface LogsQueryDraft extends QueryBuilderQueryDraftBase {
	dataSource: "logs"
}

export interface MetricsQueryDraft extends QueryBuilderQueryDraftBase {
	dataSource: "metrics"
	signalSource: QueryBuilderSignalSource
	metricName: string
	metricType: QueryBuilderMetricType
	isMonotonic: boolean
}

export interface ProductEventsQueryDraft extends QueryBuilderQueryDraftBase {
	dataSource: "product_events"
}

export type QueryBuilderQueryDraft =
	| TracesQueryDraft
	| LogsQueryDraft
	| MetricsQueryDraft
	| ProductEventsQueryDraft

export interface BuildSpecResult {
	query: QuerySpec | null
	warnings: string[]
	error: string | null
}

const METRICS_AGGREGATIONS_PERCENTILES = Arr.map(Rec.keys(METRICS_PERCENTILES), (value) => ({
	label: value,
	value,
}))

export const AGGREGATIONS_BY_SOURCE: Record<
	QueryBuilderDataSource,
	Arr.NonEmptyArray<{ label: string; value: string }>
> = {
	traces: [
		{ label: "count", value: "count" },
		{ label: "avg(duration)", value: "avg_duration" },
		{ label: "p50(duration)", value: "p50_duration" },
		{ label: "p95(duration)", value: "p95_duration" },
		{ label: "p99(duration)", value: "p99_duration" },
		{ label: "error_rate", value: "error_rate" },
		// Scored against the engine's default 500 ms threshold: a draft has no threshold field.
		{ label: "apdex", value: "apdex" },
	],
	logs: [{ label: "count", value: "count" }],
	metrics: [
		{ label: "avg", value: "avg" },
		{ label: "sum", value: "sum" },
		{ label: "min", value: "min" },
		{ label: "max", value: "max" },
		{ label: "count", value: "count" },
		{ label: "latest", value: "latest" },
		{ label: "rate", value: "rate" },
		{ label: "increase", value: "increase" },
		...METRICS_AGGREGATIONS_PERCENTILES,
	],
	// `persons` is the row-local key (UserId, else VisitorId) — no identity
	// stitching, which is the funnel's job.
	product_events: [
		{ label: "count", value: "count" },
		{ label: "uniq(sessions)", value: "sessions" },
		{ label: "uniq(persons)", value: "persons" },
		{ label: "uniq(users)", value: "users" },
		{ label: "uniq(visitors)", value: "visitors" },
		{ label: "uniq(groups)", value: "groups" },
	],
} satisfies Record<QueryBuilderDataSource, Arr.NonEmptyArray<{ label: string; value: string }>>

/**
 * The aggregations legal on traces when `valueField` names a numeric span
 * attribute — a different vocabulary from `AGGREGATIONS_BY_SOURCE.traces`,
 * because the aggregation applies to an arbitrary number rather than to
 * duration. On traces this is the only place bare `p50`/`p95`/`p99` are valid;
 * the duration percentiles are spelled `p95_duration`.
 *
 * Exported because the MCP schema doc renders it: documenting from the same
 * array the builder enforces keeps the two from drifting.
 */
export const TRACES_NUMERIC_AGGREGATIONS = TRACES_NUMERIC_AGGREGATION_FNS

/**
 * Enforcement sets, derived from the option lists above rather than retyped.
 *
 * These used to be inline `new Set([...])` literals inside
 * `buildQuerySpecFromDraft`, duplicating `AGGREGATIONS_BY_SOURCE` by hand. The
 * duplication is what let the docs drift: nothing tied the list an agent reads
 * to the list the builder accepts.
 */
const ALLOWED_AGGREGATIONS = {
	traces: new Set(Arr.map(AGGREGATIONS_BY_SOURCE.traces, (option) => option.value)),
	logs: new Set(Arr.map(AGGREGATIONS_BY_SOURCE.logs, (option) => option.value)),
	metrics: new Set(Arr.map(AGGREGATIONS_BY_SOURCE.metrics, (option) => option.value)),
	product_events: new Set(Arr.map(AGGREGATIONS_BY_SOURCE.product_events, (option) => option.value)),
} satisfies Record<QueryBuilderDataSource, ReadonlySet<string>>

const ALLOWED_TRACES_NUMERIC_AGGREGATIONS: ReadonlySet<string> = new Set(TRACES_NUMERIC_AGGREGATIONS)

// `sum` stays beside rate and increase: a delta counter exports its increment per interval, so
// `sum(Value)` per bucket is its total. Rate and increase read both temporalities (a delta sample
// is already the increment), so `rate` is first and the default whatever the counter reports.
const METRICS_AGGREGATIONS_MONOTONIC_SUM = [
	{ label: "rate", value: "rate" },
	{ label: "increase", value: "increase" },
	{ label: "sum", value: "sum" },
]

/** Why `sum` says nothing about a counter that reports running totals. */
export const CUMULATIVE_SUM_NOTE =
	"This counter reports running totals, so sum adds the same total once per sample. Use rate or increase."

// A counter seen as cumulative only: `sum` stays listed, since a saved query may hold it, but marked.
const METRICS_AGGREGATIONS_CUMULATIVE_COUNTER = Arr.map(METRICS_AGGREGATIONS_MONOTONIC_SUM, (option) =>
	option.value === "sum" ? { ...option, note: "not meaningful", title: CUMULATIVE_SUM_NOTE } : option,
)

const METRICS_AGGREGATIONS_GAUGE_LIKE = [
	{ label: "avg", value: "avg" },
	{ label: "latest", value: "latest" },
	{ label: "sum", value: "sum" },
	{ label: "min", value: "min" },
	{ label: "max", value: "max" },
	{ label: "count", value: "count" },
]

// Histograms merge buckets across series, so there is no single last sample to read, and
// percentiles are estimated from the merged buckets. `avg` stays first: it is the default.
const METRICS_AGGREGATIONS_HISTOGRAM = [
	...Arr.filter(METRICS_AGGREGATIONS_GAUGE_LIKE, ({ value }) => value !== "latest"),
	...METRICS_AGGREGATIONS_PERCENTILES,
]

/** An aggregation the picker lists; `note` and `title` mark one that says nothing for the metric. */
export type MetricsAggregationOption = Readonly<{
	label: string
	value: string
	note?: string
	title?: string
}>

/** The temporalities a metric reported with: none when unknown (a gauge, hours from before the catalog column). */
export type MetricTemporalities = ReadonlyArray<"delta" | "cumulative">

/** A monotonic sum seen as cumulative only: every sample is a running total. */
export const isCumulativeCounter = (
	metricType: QueryBuilderMetricType,
	isMonotonic: boolean | undefined,
	temporalities: MetricTemporalities | undefined,
): boolean =>
	metricType === "sum" &&
	isMonotonic !== false &&
	temporalities !== undefined &&
	temporalities.length === 1 &&
	temporalities[0] === "cumulative"

export function getMetricsAggregations(
	metricType: QueryBuilderMetricType,
	isMonotonic?: boolean,
	temporalities?: MetricTemporalities,
): ReadonlyArray<MetricsAggregationOption> {
	// A Sum metric explicitly flagged non-monotonic is an UpDownCounter — it can
	// decrease, so rate/increase are meaningless for it and the gauge-like set is
	// correct. `undefined` keeps the old assumption (Sum metrics in OpenTelemetry
	// are overwhelmingly monotonic counters) so callers that don't know stay on
	// rate/increase.
	if (isCumulativeCounter(metricType, isMonotonic, temporalities)) {
		return METRICS_AGGREGATIONS_CUMULATIVE_COUNTER
	}
	if (metricType === "sum" && isMonotonic !== false) {
		return METRICS_AGGREGATIONS_MONOTONIC_SUM
	}
	if (metricType === "histogram" || metricType === "exponential_histogram") {
		return METRICS_AGGREGATIONS_HISTOGRAM
	}
	return METRICS_AGGREGATIONS_GAUGE_LIKE
}

/**
 * The aggregation a metric keeps when it is picked: the current one when it is listed and means
 * something for the metric, else the first listed. A marked option is never picked for the user.
 */
export function resetAggregationForMetricType(
	currentAggregation: string,
	metricType: QueryBuilderMetricType,
	isMonotonic: boolean,
	temporalities?: MetricTemporalities,
): string {
	const validOptions = getMetricsAggregations(metricType, isMonotonic, temporalities)
	if (Arr.some(validOptions, (opt) => opt.value === currentAggregation && opt.note === undefined)) {
		return currentAggregation
	}
	return validOptions[0]?.value ?? "avg"
}

export { QUERY_BUILDER_METRIC_TYPES }

export const GROUP_BY_OPTIONS: Record<QueryBuilderDataSource, Array<{ label: string; value: string }>> = {
	traces: [
		{ label: "service.name", value: "service.name" },
		{ label: "span.name", value: "span.name" },
		{ label: "status.code", value: "status.code" },
		{ label: "http.method", value: "http.method" },
		{ label: "none", value: "none" },
	],
	logs: [
		{ label: "service.name", value: "service.name" },
		{ label: "severity", value: "severity" },
		{ label: "none", value: "none" },
	],
	metrics: [
		{ label: "service.name", value: "service.name" },
		{ label: "attr.*", value: "attr." },
		{ label: "resource.*", value: "resource." },
		{ label: "none", value: "none" },
	],
	product_events: [
		{ label: "event.name", value: "event.name" },
		{ label: "event.kind", value: "event.kind" },
		{ label: "source", value: "source" },
		{ label: "host", value: "host" },
		{ label: "page.path", value: "page.path" },
		{ label: "service.name", value: "service.name" },
		{ label: "group.id", value: "group.id" },
		{ label: "attr.*", value: "attr." },
		{ label: "none", value: "none" },
	],
} satisfies Record<QueryBuilderDataSource, Array<{ label: string; value: string }>>

const QUERY_BADGE_VARIANTS = ["chart-1", "chart-2", "chart-4", "chart-5", "chart-3"] as const

/** The badge variant of a query's letter chip, in its series colour. */
export function queryBadgeVariant(index: number): (typeof QUERY_BADGE_VARIANTS)[number] {
	return QUERY_BADGE_VARIANTS[Num.remainder(index, QUERY_BADGE_VARIANTS.length)] ?? QUERY_BADGE_VARIANTS[0]
}

function defaultWhereClause(): string {
	return ""
}

export function queryLabel(index: number): string {
	return String.fromCharCode(Num.sum(65, index))
}

export function formulaLabel(index: number): string {
	return `F${Num.increment(index)}`
}

export function createQueryDraft(index: number): TracesQueryDraft {
	const isDefaultErrorRateQuery = index === 0

	return {
		// @effect-diagnostics-next-line cryptoRandomUuid:off -- a client-side draft id from a sync builder
		id: crypto.randomUUID(),
		name: queryLabel(index),
		enabled: true,
		hidden: false,
		dataSource: "traces",
		whereClause: defaultWhereClause(),
		aggregation: isDefaultErrorRateQuery ? "error_rate" : "count",
		stepInterval: "",
		orderByDirection: "desc",
		addOns: {
			groupBy: true,
			having: false,
			orderBy: false,
			limit: false,
			legend: false,
		},
		groupBy: ["service.name"],
		having: "",
		orderBy: "",
		limit: "",
		legend: "",
	}
}

/**
 * Editor state for a formula, same total-vs-partial split as
 * `QueryBuilderQueryDraft`: `hidden` is always set here and optional in the
 * stored `QueryBuilderFormulaSchema`.
 */
export interface QueryBuilderFormulaDraft extends QueryBuilderFormulaPayload {
	hidden: boolean
}

export function createFormulaDraft(index: number, queryNames: string[]): QueryBuilderFormulaDraft {
	const [first = "A", second = "B"] = queryNames

	return {
		// @effect-diagnostics-next-line cryptoRandomUuid:off -- a client-side draft id from a sync builder
		id: crypto.randomUUID(),
		name: formulaLabel(index),
		expression: `${first} / ${second}`,
		legend: "Error ratio",
		hidden: false,
	}
}

export function resetQueryForDataSource(
	query: QueryBuilderQueryDraft,
	dataSource: QueryBuilderDataSource,
): QueryBuilderQueryDraft {
	const shared: QueryBuilderQueryDraftBase = {
		id: query.id,
		name: query.name,
		enabled: query.enabled,
		hidden: query.hidden,
		whereClause: query.whereClause,
		aggregation: Arr.headNonEmpty(AGGREGATIONS_BY_SOURCE[dataSource]).value,
		stepInterval: query.stepInterval,
		orderByDirection: query.orderByDirection,
		addOns: query.addOns,
		groupBy: query.groupBy,
		having: query.having,
		orderBy: query.orderBy,
		limit: query.limit,
		legend: query.legend,
	}

	if (dataSource === "metrics") {
		const prev = query.dataSource === "metrics" ? query : undefined
		return {
			...shared,
			dataSource: "metrics",
			signalSource: prev?.signalSource ?? "default",
			metricName: prev?.metricName ?? "",
			metricType: prev?.metricType ?? "gauge",
			isMonotonic: prev?.isMonotonic ?? false,
		}
	}

	return { ...shared, dataSource }
}

function parseBucketSeconds(raw: string): number | undefined {
	const trimmed = Str.toLowerCase(Str.trim(raw))
	if (!trimmed) return undefined

	const shorthandMatch = Str.match(
		/^(\d+)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days)?$/,
	)(trimmed)
	if (Option.isNone(shorthandMatch)) {
		return undefined
	}
	const shorthand = shorthandMatch.value

	const amount = Number.parseInt(shorthand[1] ?? "", 10)
	if (!Number.isFinite(amount) || amount <= 0) {
		return undefined
	}

	const unit = shorthand[2]
	if (!unit || Str.startsWith("s")(unit) || Str.startsWith("sec")(unit) || Str.startsWith("second")(unit)) {
		return amount
	}

	if (Str.startsWith("m")(unit) || Str.startsWith("min")(unit)) {
		return Num.multiply(amount, 60)
	}

	if (Str.startsWith("h")(unit) || Str.startsWith("hr")(unit) || Str.startsWith("hour")(unit)) {
		return Num.multiply(Num.multiply(amount, 60), 60)
	}

	if (Str.startsWith("d")(unit) || Str.startsWith("day")(unit)) {
		return Num.multiply(Num.multiply(Num.multiply(amount, 60), 60), 24)
	}

	return undefined
}

interface AccumulatedAttributeFilterLeaf {
	key: string
	value?: string | undefined
	mode: "equals" | "exists" | "gt" | "gte" | "lt" | "lte" | "contains" | "has"
	negated?: boolean | undefined
}

interface AccumulatedAttributeFilter extends AccumulatedAttributeFilterLeaf {
	/** The other members of an `(a OR b)` group; see `AttributeFilter.or`. */
	or?: AccumulatedAttributeFilterLeaf[] | undefined
}

interface AttributeFilterAccumulator {
	attributeFilters: AccumulatedAttributeFilter[]
	resourceAttributeFilters: AccumulatedAttributeFilter[]
}

/**
 * Lowers an `(a OR b)` where-clause group onto one attribute filter with `or`
 * alternatives. Each member goes through the source's own clause handler on an
 * empty accumulator, so key aliases, casing and the bare-key fallback apply as
 * they do outside a group. A member that lands anywhere but a single attribute
 * filter (a named dimension like `service.name`), or members split across span
 * and resource attributes, cannot be OR-ed and the group is dropped with a
 * warning.
 */
function applyOrGroup<A extends AttributeFilterAccumulator>(
	filters: A,
	group: readonly WhereClauseInput[],
	apply: (acc: A, clause: WhereClauseInput, warnings: string[]) => A,
	empty: A,
	source: string,
	warnings: string[],
): A {
	const label = `(${Arr.join(
		Arr.map(group, (c) => Str.trim(`${typedKey(c)} ${c.operator} ${c.value}`)),
		" OR ",
	)})`
	const members: Array<{ map: keyof AttributeFilterAccumulator; filter: AccumulatedAttributeFilter }> = []
	const emptyFields = new Map<string, unknown>(Rec.toEntries(empty))
	for (const clause of group) {
		const memberWarnings: string[] = []
		const next = apply(empty, clause, memberWarnings)
		// Fields the empty accumulator already carries (the metrics metric name) are not set by the member.
		const setsOtherField = Arr.some(
			Rec.toEntries(next),
			([field, value]) =>
				field !== "attributeFilters" &&
				field !== "resourceAttributeFilters" &&
				value !== undefined &&
				value !== emptyFields.get(field),
		)
		const map: "attributeFilters" | "resourceAttributeFilters" | undefined =
			next.attributeFilters.length === 1 && next.resourceAttributeFilters.length === 0
				? "attributeFilters"
				: next.resourceAttributeFilters.length === 1 && next.attributeFilters.length === 0
					? "resourceAttributeFilters"
					: undefined
		const filter = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(map), (map) => next[map][0]))
		if (memberWarnings.length > 0 || setsOtherField || map === undefined || filter === undefined) {
			warnings.push(`${source} OR group ignored: only attribute filters can be OR-ed: ${label}`)
			return filters
		}
		members.push({ map, filter })
	}
	const [first, ...rest] = members
	if (first === undefined) return filters
	if (Arr.some(rest, (m) => m.map !== first.map)) {
		warnings.push(`${source} OR group ignored: its members mix span and resource attributes: ${label}`)
		return filters
	}
	if (filters[first.map].length >= 5) {
		warnings.push(`Maximum of 5 filters per attribute map; ignoring ${label}`)
		return filters
	}
	const combined: AccumulatedAttributeFilter = { ...first.filter, or: Arr.map(rest, (m) => m.filter) }
	return { ...filters, [first.map]: [...filters[first.map], combined] }
}

type TracesMatchModeField = "serviceName" | "spanName" | "deploymentEnv"

interface TracesFilterAccumulator {
	serviceName?: string | undefined
	spanName?: string | undefined
	rootSpansOnly?: boolean
	errorsOnly?: boolean
	environments?: string[]
	commitShas?: string[]
	minDurationMs?: number
	maxDurationMs?: number
	matchModes?: Partial<Record<TracesMatchModeField, "contains">> | undefined
	excludedServiceNames?: string[]
	excludedSpanNames?: string[]
	excludedEnvironments?: string[]
	excludedCommitShas?: string[]
	attributeFilters: AccumulatedAttributeFilter[]
	groupByAttributeKeys?: string[]
	groupByResourceAttributeKey?: string
	resourceAttributeFilters: AccumulatedAttributeFilter[]
}

interface WhereClauseInput {
	key: string
	rawKey?: string
	operator: string
	value: string
}

// Attribute Map keys are case-sensitive, so they come from the key as typed.
// `attr.` / `resource.` are ASCII, so slicing the raw key at the prefix is safe.
function typedKey(clause: WhereClauseInput, prefixLength = 0): string {
	return Str.slice(prefixLength)(Str.trim(clause.rawKey ?? clause.key))
}

// Maps a parsed where-clause operator to a positive attribute-filter `mode`
// plus a `negated` flag. The CH compiler (`buildAttrFilterCondition`) wraps a
// negated filter in `NOT (...)`, so `!=`/`!contains`/`!exists` reuse the
// positive mode with `negated: true` rather than introducing new modes. This is
// the bug fix for negation silently collapsing into the positive predicate.
function operatorToAttrFilter(operator: string): {
	mode: AccumulatedAttributeFilter["mode"]
	negated: boolean
} {
	return Match.value(operator).pipe(
		Match.when("exists", () => ({ mode: "exists" as const, negated: false })),
		Match.when("!exists", () => ({ mode: "exists" as const, negated: true })),
		Match.when(">", () => ({ mode: "gt" as const, negated: false })),
		Match.when(">=", () => ({ mode: "gte" as const, negated: false })),
		Match.when("<", () => ({ mode: "lt" as const, negated: false })),
		Match.when("<=", () => ({ mode: "lte" as const, negated: false })),
		Match.when("contains", () => ({ mode: "contains" as const, negated: false })),
		Match.when("!contains", () => ({ mode: "contains" as const, negated: true })),
		Match.when("has", () => ({ mode: "has" as const, negated: false })),
		Match.when("!has", () => ({ mode: "has" as const, negated: true })),
		Match.when("!=", () => ({ mode: "equals" as const, negated: true })),
		Match.orElse(() => ({ mode: "equals" as const, negated: false })),
	)
}

function makeAttrFilter(attributeKey: string, operator: string, value: string): AccumulatedAttributeFilter {
	const { mode, negated } = operatorToAttrFilter(operator)
	const hasValue = operator !== "exists" && operator !== "!exists"
	return {
		key: attributeKey,
		mode,
		...(negated ? { negated: true } : undefined),
		...(hasValue ? { value } : undefined),
	}
}

type DimensionPredicate =
	| { readonly kind: "include"; readonly values: string[]; readonly contains: boolean }
	| { readonly kind: "exclude"; readonly values: string[] }

/**
 * Lowers a clause on a column-backed dimension (service, span name, env, ...)
 * to an include or exclude list. An operator the column cannot take warns
 * instead of degrading into an exact match on the value.
 */
function dimensionPredicate(
	clause: WhereClauseInput,
	warnings: string[],
	source: string,
	options: { readonly csv: boolean; readonly contains: boolean },
): DimensionPredicate | undefined {
	const values = options.csv ? splitCsv(clause.value) : [clause.value]
	if (clause.operator === "=") return { kind: "include", values, contains: false }
	if (clause.operator === "!=") return { kind: "exclude", values }
	if (clause.operator === "contains" && options.contains) {
		return { kind: "include", values: [clause.value], contains: true }
	}
	const supported = options.contains ? "=, != and contains" : "= and !="
	warnings.push(`${source} filter ${clause.key} supports only ${supported}; ignoring ${clause.operator}`)
	return undefined
}

function withMatchMode(
	modes: TracesFilterAccumulator["matchModes"],
	field: TracesMatchModeField,
	contains: boolean,
): TracesFilterAccumulator["matchModes"] {
	const { [field]: _dropped, ...rest } = modes ?? {}
	const next = contains ? { ...rest, [field]: "contains" as const } : rest
	return Rec.keys(next).length > 0 ? next : undefined
}

function applyTracesDimension(
	filters: TracesFilterAccumulator,
	clause: WhereClauseInput,
	warnings: string[],
	field: {
		readonly options: { readonly csv: boolean; readonly contains: boolean }
		readonly include: (values: string[]) => Partial<TracesFilterAccumulator>
		readonly exclude: (values: string[]) => Partial<TracesFilterAccumulator>
		readonly matchMode?: TracesMatchModeField
	},
): TracesFilterAccumulator {
	const predicate = dimensionPredicate(clause, warnings, "Traces", field.options)
	if (!predicate) return filters
	if (predicate.kind === "exclude") return { ...filters, ...field.exclude(predicate.values) }
	return {
		...filters,
		...field.include(predicate.values),
		...(field.matchMode
			? { matchModes: withMatchMode(filters.matchModes, field.matchMode, predicate.contains) }
			: undefined),
	}
}

// Keys backed by a scalar filter field only take `=`; anything else warns.
function requireEquals(clause: WhereClauseInput, warnings: string[], source = "Traces"): boolean {
	if (clause.operator === "=") return true
	warnings.push(`${source} filter ${clause.key} supports only =; ignoring ${clause.operator}`)
	return false
}

function applyTracesClause(
	filters: TracesFilterAccumulator,
	clause: WhereClauseInput,
	warnings: string[],
): TracesFilterAccumulator {
	const key = normalizeKey(clause.key)

	// Handle attr.* and resource.* prefixes before Match
	if (Str.startsWith("attr.")(key)) {
		const attributeKey = typedKey(clause, 5)
		if (filters.attributeFilters.length >= 5) {
			warnings.push(`Maximum of 5 attr.* filters supported; ignoring attr.${attributeKey}`)
			return filters
		}
		return {
			...filters,
			attributeFilters: [
				...filters.attributeFilters,
				// `attr.span.kind` is the attribute of that name, not the span's kind.
				makeAttrFilter(spanAttributeFilterKey(attributeKey), clause.operator, clause.value),
			],
		}
	}

	if (Str.startsWith("resource.")(key)) {
		const resourceKey = typedKey(clause, 9)
		if (filters.resourceAttributeFilters.length >= 5) {
			warnings.push(`Maximum of 5 resource.* filters supported; ignoring resource.${resourceKey}`)
			return filters
		}
		return {
			...filters,
			resourceAttributeFilters: [
				...filters.resourceAttributeFilters,
				makeAttrFilter(resourceKey, clause.operator, clause.value),
			],
		}
	}

	return Match.value(key).pipe(
		Match.when("service.name", () =>
			applyTracesDimension(filters, clause, warnings, {
				options: { csv: false, contains: true },
				include: (values) => ({ serviceName: values[0] }),
				exclude: (values) => ({
					excludedServiceNames: [...(filters.excludedServiceNames ?? []), ...values],
				}),
				matchMode: "serviceName",
			}),
		),
		Match.when("span.name", () =>
			applyTracesDimension(filters, clause, warnings, {
				options: { csv: false, contains: true },
				include: (values) => ({ spanName: values[0] }),
				exclude: (values) => ({
					excludedSpanNames: [...(filters.excludedSpanNames ?? []), ...values],
				}),
				matchMode: "spanName",
			}),
		),
		Match.when("deployment.environment", () =>
			applyTracesDimension(filters, clause, warnings, {
				options: { csv: true, contains: true },
				include: (values) => ({ environments: values }),
				exclude: (values) => ({
					excludedEnvironments: [...(filters.excludedEnvironments ?? []), ...values],
				}),
				matchMode: "deploymentEnv",
			}),
		),
		Match.when("vcs.ref.head.revision", () =>
			applyTracesDimension(filters, clause, warnings, {
				options: { csv: true, contains: false },
				include: (values) => ({ commitShas: values }),
				exclude: (values) => ({
					excludedCommitShas: [...(filters.excludedCommitShas ?? []), ...values],
				}),
			}),
		),
		Match.when("root_only", () => {
			if (!requireEquals(clause, warnings)) return filters
			const boolValue = parseBoolean(clause.value)
			if (boolValue == null) {
				warnings.push(`Invalid root_only value ignored: ${clause.value}`)
				return filters
			}
			return { ...filters, rootSpansOnly: boolValue }
		}),
		Match.when("has_error", () => {
			if (!requireEquals(clause, warnings)) return filters
			const boolValue = parseBoolean(clause.value)
			if (boolValue == null) {
				warnings.push(`Invalid has_error value ignored: ${clause.value}`)
				return filters
			}
			return { ...filters, errorsOnly: boolValue }
		}),
		Match.whenOr("min_duration_ms", "max_duration_ms", (durationKey) => {
			if (!requireEquals(clause, warnings)) return filters
			const numeric = parseNumber(clause.value)
			if (numeric == null) {
				warnings.push(`Invalid ${durationKey} value ignored: ${clause.value}`)
				return filters
			}
			return durationKey === "min_duration_ms"
				? { ...filters, minDurationMs: numeric }
				: { ...filters, maxDurationMs: numeric }
		}),
		Match.orElse(() => {
			// A bare key outside the small structured allowlist is almost always a
			// span attribute (`query.context`, `error.type`, `db.system`, …).
			// Silently dropping the predicate was the #1 "confidently-wrong
			// dashboard" footgun, so treat it as `attr.<key>` — on traces every
			// Map-backed attribute is reachable this way. The only genuine drop
			// left is exceeding the 5-filter cap, which still warns (and is
			// escalated to a hard write error by the widget mutation tools).
			if (filters.attributeFilters.length >= 5) {
				warnings.push(`Maximum of 5 attr.* filters supported; ignoring ${clause.key}`)
				return filters
			}
			// Kind and status are fields of the span: the engine reads them by this exact key.
			const attributeKey = Option.isSome(spanFieldOf(key)) ? key : typedKey(clause)
			return {
				...filters,
				attributeFilters: [
					...filters.attributeFilters,
					makeAttrFilter(attributeKey, clause.operator, clause.value),
				],
			}
		}),
	)
}

interface LogsFilterAccumulator {
	serviceName?: string | undefined
	severity?: string | undefined
	search?: string
	excludedServiceNames?: string[]
	excludedSeverities?: string[]
	groupByAttributeKey?: string
	groupByResourceAttributeKey?: string
	attributeFilters: AccumulatedAttributeFilter[]
	resourceAttributeFilters: AccumulatedAttributeFilter[]
}

function applyLogsClause(
	filters: LogsFilterAccumulator,
	clause: WhereClauseInput,
	warnings: string[],
): LogsFilterAccumulator {
	const key = normalizeKey(clause.key)

	if (Str.startsWith("attr.")(key) || Str.startsWith("resource.")(key)) {
		const isResource = Str.startsWith("resource.")(key)
		const prefix = isResource ? "resource" : "attr"
		const attributeKey = typedKey(clause, Num.increment(prefix.length))
		const target = isResource ? filters.resourceAttributeFilters : filters.attributeFilters
		if (target.length >= 5) {
			warnings.push(`Maximum of 5 ${prefix}.* filters supported; ignoring ${prefix}.${attributeKey}`)
			return filters
		}
		const next = [...target, makeAttrFilter(attributeKey, clause.operator, clause.value)]
		return isResource
			? { ...filters, resourceAttributeFilters: next }
			: { ...filters, attributeFilters: next }
	}

	return Match.value(key).pipe(
		Match.when("service.name", () => {
			const predicate = dimensionPredicate(clause, warnings, "Logs", { csv: false, contains: false })
			if (!predicate) return filters
			return predicate.kind === "include"
				? { ...filters, serviceName: predicate.values[0] }
				: {
						...filters,
						excludedServiceNames: [...(filters.excludedServiceNames ?? []), ...predicate.values],
					}
		}),
		Match.when("severity", () => {
			const predicate = dimensionPredicate(clause, warnings, "Logs", { csv: false, contains: false })
			if (!predicate) return filters
			return predicate.kind === "include"
				? { ...filters, severity: predicate.values[0] }
				: {
						...filters,
						excludedSeverities: [...(filters.excludedSeverities ?? []), ...predicate.values],
					}
		}),
		// Message text search, same keys and operators as the logs list widget.
		// `=` is a substring match too: the spec has only the one search string.
		Match.whenOr("body", "message", "search", () => {
			if (clause.operator !== "=" && clause.operator !== "contains") {
				warnings.push(
					`Logs filter ${clause.key} supports only = and contains; ignoring ${clause.operator}`,
				)
				return filters
			}
			if (filters.search !== undefined) {
				warnings.push(
					`Only one body filter supported; ignoring ${clause.key} ${clause.operator} ${clause.value}`,
				)
				return filters
			}
			return { ...filters, search: clause.value }
		}),
		Match.orElse(() => {
			warnings.push(`Unsupported logs filter ignored: ${clause.key}`)
			return filters
		}),
	)
}

function buildLogsSpecFilters(acc: LogsFilterAccumulator): Record<string, unknown> | undefined {
	const filters: Record<string, unknown> = {}
	for (const [field, value] of Rec.toEntries<string, unknown>({ ...acc })) {
		if (value !== undefined && !(Arr.isArray(value) && value.length === 0)) filters[field] = value
	}
	return Rec.keys(filters).length > 0 ? filters : undefined
}

interface ProductEventsFilterAccumulator {
	eventNames?: string[]
	kinds?: string[]
	sources?: string[]
	hosts?: string[]
	pagePaths?: string[]
	serviceNames?: string[]
	userIds?: string[]
	groupIds?: string[]
	excludedEventNames?: string[]
	excludedKinds?: string[]
	excludedSources?: string[]
	excludedHosts?: string[]
	excludedPagePaths?: string[]
	excludedServiceNames?: string[]
	referrerHost?: string
	country?: string
	deviceType?: string
	browserName?: string
	osName?: string
	language?: string
	utmSource?: string
	utmMedium?: string
	utmCampaign?: string
	visitorType?: "new" | "returning"
	groupByAttributeKey?: string
	groupByUserPropertyKey?: string
	groupByGroupPropertyKey?: string
	attributeFilters: AccumulatedAttributeFilter[]
	userPropertyFilters: AccumulatedAttributeFilter[]
	groupPropertyFilters: AccumulatedAttributeFilter[]
}

/** Row columns that take `=` / `!=` with a comma-separated value list. */
const PRODUCT_EVENT_LIST_FIELDS = {
	"event.name": ["eventNames", "excludedEventNames"],
	event: ["eventNames", "excludedEventNames"],
	event_name: ["eventNames", "excludedEventNames"],
	"event.kind": ["kinds", "excludedKinds"],
	kind: ["kinds", "excludedKinds"],
	source: ["sources", "excludedSources"],
	host: ["hosts", "excludedHosts"],
	"page.path": ["pagePaths", "excludedPagePaths"],
	page_path: ["pagePaths", "excludedPagePaths"],
	path: ["pagePaths", "excludedPagePaths"],
	"service.name": ["serviceNames", "excludedServiceNames"],
	service: ["serviceNames", "excludedServiceNames"],
	"user.id": ["userIds", "userIds"],
	"group.id": ["groupIds", "groupIds"],
} as const satisfies Record<
	string,
	readonly [keyof ProductEventsFilterAccumulator, keyof ProductEventsFilterAccumulator]
>

/** `session_replays` dimensions — equality only, they lower to the analytics semi-join. */
const PRODUCT_EVENT_SESSION_FIELDS = {
	"referrer.host": "referrerHost",
	referrer_host: "referrerHost",
	referrer: "referrerHost",
	country: "country",
	"device.type": "deviceType",
	device_type: "deviceType",
	device: "deviceType",
	browser: "browserName",
	"browser.name": "browserName",
	os: "osName",
	"os.name": "osName",
	language: "language",
	"utm.source": "utmSource",
	utm_source: "utmSource",
	"utm.medium": "utmMedium",
	utm_medium: "utmMedium",
	"utm.campaign": "utmCampaign",
	utm_campaign: "utmCampaign",
} as const satisfies Record<string, keyof ProductEventsFilterAccumulator>

function applyProductEventsClause(
	filters: ProductEventsFilterAccumulator,
	clause: { key: string; rawKey?: string; operator: string; value: string },
	warnings: string[],
): ProductEventsFilterAccumulator {
	const key = normalizeKey(clause.key)
	// Prop keys keep their case: `Attributes` is a case-sensitive Map of the customer's own names.
	const rawKey = Str.trim(clause.rawKey ?? clause.key)
	const attributeKey = Str.startsWith("attr.")(key) ? Str.slice(5)(rawKey) : undefined

	if (attributeKey === undefined && Rec.has<string, unknown>(PRODUCT_EVENT_LIST_FIELDS, key)) {
		const [positive, negative] = PRODUCT_EVENT_LIST_FIELDS[key as keyof typeof PRODUCT_EVENT_LIST_FIELDS]
		if (clause.operator !== "=" && clause.operator !== "!=") {
			warnings.push(
				`Product events filter ${clause.key} supports only = and !=; ignoring ${clause.operator}`,
			)
			return filters
		}
		if (clause.operator === "!=" && positive === negative) {
			warnings.push(`Product events filter ${clause.key} supports only =; ignoring !=`)
			return filters
		}
		const target = clause.operator === "=" ? positive : negative
		const values = splitCsv(clause.value)
		return {
			...filters,
			[target]: clause.operator === "=" ? values : [...(filters[target] ?? []), ...values],
		}
	}

	if (attributeKey === undefined && Rec.has<string, unknown>(PRODUCT_EVENT_SESSION_FIELDS, key)) {
		if (clause.operator !== "=") {
			warnings.push(`Product events filter ${clause.key} supports only =; ignoring ${clause.operator}`)
			return filters
		}
		const target = PRODUCT_EVENT_SESSION_FIELDS[key as keyof typeof PRODUCT_EVENT_SESSION_FIELDS]
		return { ...filters, [target]: clause.value }
	}

	if (attributeKey === undefined && (key === "visitor.type" || key === "visitor_type")) {
		if (clause.operator !== "=") {
			warnings.push(`Product events filter ${clause.key} supports only =; ignoring ${clause.operator}`)
			return filters
		}
		if (clause.value !== "new" && clause.value !== "returning") {
			warnings.push(`Invalid visitor.type value ignored: ${clause.value}`)
			return filters
		}
		return { ...filters, visitorType: clause.value }
	}

	// `person.<key>` and `account.<key>`: the user's or the account's property, not the event's.
	const property = Str.startsWith(USER_PROPERTY_PREFIX.prefix)(key)
		? ({ field: "userPropertyFilters", prefix: USER_PROPERTY_PREFIX.prefix } as const)
		: Str.startsWith(GROUP_PROPERTY_PREFIX.prefix)(key)
			? ({ field: "groupPropertyFilters", prefix: GROUP_PROPERTY_PREFIX.prefix } as const)
			: undefined
	if (property !== undefined) {
		const propertyKey = Str.slice(property.prefix.length)(rawKey)
		if (propertyKey === "") {
			warnings.push(`Invalid ${property.prefix}* filter ignored: ${clause.key}`)
			return filters
		}
		if (filters[property.field].length >= 5) {
			warnings.push(`Maximum of 5 ${property.prefix}* filters supported; ignoring ${clause.key}`)
			return filters
		}
		return {
			...filters,
			[property.field]: [
				...filters[property.field],
				makeAttrFilter(propertyKey, clause.operator, clause.value),
			],
		}
	}

	// Anything else is a `track()` prop, prefixed or bare — same rule as traces.
	const propKey = attributeKey ?? rawKey
	if (!propKey) {
		warnings.push(`Invalid attr.* filter ignored: ${clause.key}`)
		return filters
	}
	if (filters.attributeFilters.length >= 5) {
		warnings.push(`Maximum of 5 attr.* filters supported; ignoring ${clause.key}`)
		return filters
	}
	return {
		...filters,
		attributeFilters: [
			...filters.attributeFilters,
			makeAttrFilter(propKey, clause.operator, clause.value),
		],
	}
}

/** The warning for a second key where the spec holds one group column of that kind. */
const singleGroupKeyWarning = (source: string, prefix: string, key: string): string =>
	`${source} queries support a single ${prefix}* group by; ignoring ${prefix}${key}`

function resolveProductEventsGroupByToken(
	raw: string,
	filters: ProductEventsFilterAccumulator,
	warnings: string[],
): ProductEventsGroupByKey | null {
	const resolution = resolveGroupByToken("product_events", GROUP_BY_ALIASES.product_events, raw)
	switch (resolution._tag) {
		case "Empty":
			return null
		case "Rejected":
			warnings.push(resolution.warning)
			return null
		case "Literal":
			return resolution.token
		case "Prefixed": {
			const key = resolution.key
			// One group column per kind of key, as on metrics.
			const [field, prefix] =
				resolution.token === "user_property"
					? (["groupByUserPropertyKey", USER_PROPERTY_PREFIX.prefix] as const)
					: resolution.token === "group_property"
						? (["groupByGroupPropertyKey", GROUP_PROPERTY_PREFIX.prefix] as const)
						: (["groupByAttributeKey", ATTRIBUTE_PREFIX.prefix] as const)
			const current = filters[field]
			if (current !== undefined && current !== key) {
				warnings.push(singleGroupKeyWarning("Product events", prefix, key))
				return null
			}
			filters[field] = key
			return resolution.token
		}
	}
}

function buildProductEventsSpecFilters(
	acc: ProductEventsFilterAccumulator,
): Record<string, unknown> | undefined {
	const { attributeFilters, userPropertyFilters, groupPropertyFilters, ...rest } = acc
	const filters: Record<string, unknown> = {}
	for (const [field, value] of Rec.toEntries<string, unknown>({
		...rest,
		attributeFilters,
		userPropertyFilters,
		groupPropertyFilters,
	})) {
		if (value !== undefined && !(Arr.isArray(value) && value.length === 0)) filters[field] = value
	}
	return Rec.keys(filters).length > 0 ? filters : undefined
}

interface MetricsFilterAccumulator {
	metricName: string
	metricType: QueryBuilderMetricType
	serviceName?: string | undefined
	environments?: string[] | undefined
	groupByAttributeKey?: string | undefined
	groupByResourceAttributeKey?: string | undefined
	groupByAttributeKeys?: string[] | undefined
	groupByResourceAttributeKeys?: string[] | undefined
	attributeFilters: AccumulatedAttributeFilter[]
	resourceAttributeFilters: AccumulatedAttributeFilter[]
}

function applyMetricsClause(
	filters: MetricsFilterAccumulator,
	clause: WhereClauseInput,
	warnings: string[],
): MetricsFilterAccumulator {
	const key = normalizeKey(clause.key)

	// Datapoint labels live in the Attributes map. Every operator applies, so
	// `attr.state != idle` can drop one state of a per-state metric.
	if (Str.startsWith("attr.")(key)) {
		const attributeKey = typedKey(clause, 5)
		if (filters.attributeFilters.length >= 5) {
			warnings.push(`Maximum of 5 attr.* filters supported; ignoring attr.${attributeKey}`)
			return filters
		}
		return {
			...filters,
			attributeFilters: [
				...filters.attributeFilters,
				makeAttrFilter(attributeKey, clause.operator, clause.value),
			],
		}
	}

	// Host/pod/node identity on metrics lives in the ResourceAttributes map —
	// `resource.<key>` filters predicate on it (mirrors the traces handler).
	if (Str.startsWith("resource.")(key)) {
		const resourceKey = typedKey(clause, 9)
		if (filters.resourceAttributeFilters.length >= 5) {
			warnings.push(`Maximum of 5 resource.* filters supported; ignoring resource.${resourceKey}`)
			return filters
		}
		return {
			...filters,
			resourceAttributeFilters: [
				...filters.resourceAttributeFilters,
				makeAttrFilter(resourceKey, clause.operator, clause.value),
			],
		}
	}

	// The metrics filters carry no exclusion or substring fields for these keys.
	if (
		(key === "service.name" || key === "deployment.environment" || key === "metric.type") &&
		!requireEquals(clause, warnings, "Metrics")
	) {
		return filters
	}

	return Match.value(key).pipe(
		Match.when("service.name", () => ({ ...filters, serviceName: clause.value })),
		Match.when("deployment.environment", () => ({
			...filters,
			environments: splitCsv(clause.value),
		})),
		Match.when("metric.type", () => {
			if (QUERY_BUILDER_METRIC_TYPES.includes(clause.value as QueryBuilderMetricType)) {
				return { ...filters, metricType: clause.value as QueryBuilderMetricType }
			}
			warnings.push(`Invalid metric.type ignored: ${clause.value}`)
			return filters
		}),
		Match.orElse(() => {
			warnings.push(`Unsupported metrics filter ignored: ${clause.key}`)
			return filters
		}),
	)
}

// ONE alias map per data source is the authority for what a group-by token
// means. The dashboard query-spec builder below and the exported
// `resolveGroupBy` (used by alert compilation) both resolve through it, and the
// documented `GROUP_BY_TOKENS` catalogue — rendered into the MCP schema doc —
// is generated from it. Keeping these three in step by hand did not work: the
// catalogue and the builder accepted the snake_case aliases
// (`service_name`, `span_name`, `status_code`, `severity_text`) while
// `resolveGroupBy` did not, so a token an agent read out of the docs and saved
// in a dashboard widget hard-failed validation the moment the same expression
// was compiled for an alert rule.
//
// Consumer policy is deliberately NOT in here. Which tokens a surface offers,
// how many `attr.*` dimensions it tolerates, and whether an unusable token is a
// warning or a hard error stay with the consumer.

type TracesGroupByKey = "service" | "span_name" | "status_code" | "http_method" | "attribute" | "none"
type LogsGroupByKey = "service" | "severity" | "attribute" | "resource_attribute" | "none"
type ProductEventsGroupByKey =
	| "event_name"
	| "kind"
	| "source"
	| "host"
	| "page_path"
	| "service"
	| "group"
	| "attribute"
	| "user_property"
	| "group_property"
	| "none"
type MetricsGroupByKey = "service" | "attribute" | "resource_attribute" | "none"

/** Which bucket a prefixed token's key lands in. */
type GroupByKeyBucket = "attributeKeys" | "resourceAttributeKeys" | "propertyKeys"

interface GroupByPrefixSpec<K extends string> {
	readonly prefix: string
	readonly token: K
	readonly bucket: GroupByKeyBucket
}

interface GroupBySourceSpec<K extends string> {
	/** Accepted literal token → canonical QuerySpec group dimension. */
	readonly aliases: Readonly<Record<string, K>>
	readonly prefixes: ReadonlyArray<GroupByPrefixSpec<K>>
}

const ATTRIBUTE_PREFIX = {
	prefix: "attr.",
	token: "attribute",
	bucket: "attributeKeys",
} as const satisfies GroupByPrefixSpec<"attribute">

const RESOURCE_PREFIX = {
	prefix: "resource.",
	token: "resource_attribute",
	bucket: "resourceAttributeKeys",
} as const satisfies GroupByPrefixSpec<"resource_attribute">

/** Traces have one `attribute` group dimension; a resource key fills it from `ResourceAttributes`. */
const TRACES_RESOURCE_PREFIX = {
	prefix: "resource.",
	token: "attribute",
	bucket: "resourceAttributeKeys",
} as const satisfies GroupByPrefixSpec<"attribute">

/** A user property (`person.plan`): identify() traits and set writes, at their current value. */
const USER_PROPERTY_PREFIX = {
	prefix: "person.",
	token: "user_property",
	bucket: "propertyKeys",
} as const satisfies GroupByPrefixSpec<"user_property">

/** An account property (`account.tier`), read on the event's group. */
const GROUP_PROPERTY_PREFIX = {
	prefix: "account.",
	token: "group_property",
	bucket: "propertyKeys",
} as const satisfies GroupByPrefixSpec<"group_property">

/** Every prefix any source understands — a token wearing one of these is a
 * prefixed group-by everywhere, so a source that does not support it says so
 * rather than reporting it as an unknown token. */
const ALL_GROUP_BY_PREFIXES = [
	ATTRIBUTE_PREFIX,
	RESOURCE_PREFIX,
	USER_PROPERTY_PREFIX,
	GROUP_PROPERTY_PREFIX,
] as const

const GROUP_BY_ALIASES = {
	traces: {
		// snake_case aliases match the warehouse column spellings — dashboard
		// widget presets (and widgets persisted from them) use those, so
		// dropping them silently broke every preset breakdown (MAP-49).
		aliases: {
			service: "service",
			"service.name": "service",
			service_name: "service",
			span: "span_name",
			"span.name": "span_name",
			span_name: "span_name",
			status: "status_code",
			"status.code": "status_code",
			status_code: "status_code",
			"http.method": "http_method",
			none: "none",
			all: "none",
		},
		prefixes: [ATTRIBUTE_PREFIX, TRACES_RESOURCE_PREFIX],
	},
	logs: {
		aliases: {
			service: "service",
			"service.name": "service",
			service_name: "service",
			severity: "severity",
			severity_text: "severity",
			none: "none",
			all: "none",
		},
		prefixes: [ATTRIBUTE_PREFIX, RESOURCE_PREFIX],
	},
	metrics: {
		aliases: {
			service: "service",
			"service.name": "service",
			none: "none",
			all: "none",
		},
		prefixes: [ATTRIBUTE_PREFIX, RESOURCE_PREFIX],
	},
	product_events: {
		aliases: {
			event: "event_name",
			"event.name": "event_name",
			event_name: "event_name",
			kind: "kind",
			"event.kind": "kind",
			source: "source",
			host: "host",
			page: "page_path",
			"page.path": "page_path",
			page_path: "page_path",
			service: "service",
			"service.name": "service",
			service_name: "service",
			group: "group",
			"group.id": "group",
			none: "none",
			all: "none",
		},
		prefixes: [ATTRIBUTE_PREFIX, USER_PROPERTY_PREFIX, GROUP_PROPERTY_PREFIX],
	},
} as const satisfies {
	readonly traces: GroupBySourceSpec<TracesGroupByKey>
	readonly logs: GroupBySourceSpec<LogsGroupByKey>
	readonly metrics: GroupBySourceSpec<MetricsGroupByKey>
	readonly product_events: GroupBySourceSpec<ProductEventsGroupByKey>
}

/**
 * The documented group-by vocabulary, per source — generated from
 * `GROUP_BY_ALIASES` so the docs cannot drift from the resolvers.
 */
export const GROUP_BY_TOKENS = {
	traces: {
		literals: Rec.keys(GROUP_BY_ALIASES.traces.aliases),
		prefixes: Arr.map(GROUP_BY_ALIASES.traces.prefixes, (p) => p.prefix),
	},
	logs: {
		literals: Rec.keys(GROUP_BY_ALIASES.logs.aliases),
		prefixes: Arr.map(GROUP_BY_ALIASES.logs.prefixes, (p) => p.prefix),
	},
	metrics: {
		literals: Rec.keys(GROUP_BY_ALIASES.metrics.aliases),
		prefixes: Arr.map(GROUP_BY_ALIASES.metrics.prefixes, (p) => p.prefix),
	},
	product_events: {
		literals: Rec.keys(GROUP_BY_ALIASES.product_events.aliases),
		prefixes: Arr.map(GROUP_BY_ALIASES.product_events.prefixes, (p) => p.prefix),
	},
} satisfies Readonly<
	Record<
		QueryBuilderDataSource,
		{ readonly literals: ReadonlyArray<string>; readonly prefixes: ReadonlyArray<string> }
	>
>

type GroupByTokenResolution<K extends string> =
	/** Blank/whitespace-only input — skip it without warning. */
	| { readonly _tag: "Empty" }
	| { readonly _tag: "Literal"; readonly token: K }
	| {
			readonly _tag: "Prefixed"
			readonly token: K
			readonly bucket: GroupByKeyBucket
			readonly key: string
	  }
	| { readonly _tag: "Rejected"; readonly warning: string }

/**
 * The single group-by token interpreter. Normalises the raw token, applies the
 * source's prefix handlers, then its alias map. It never decides policy — it
 * only answers "what does this token mean for this source".
 */
function resolveGroupByToken<K extends string>(
	source: QueryBuilderDataSource,
	spec: GroupBySourceSpec<K>,
	raw: string,
): GroupByTokenResolution<K> {
	const token = Str.toLowerCase(Str.trim(raw))
	if (!token) return { _tag: "Empty" }

	for (const known of ALL_GROUP_BY_PREFIXES) {
		if (!Str.startsWith(known.prefix)(token)) continue
		// Attribute Map keys are case-sensitive: keep the key as typed. Prefixes are ASCII, so the slice is safe.
		const key = Str.slice(known.prefix.length)(Str.trim(raw))
		if (!key) return { _tag: "Rejected", warning: `Invalid ${known.prefix}* group by ignored` }
		const supported = Arr.findFirst(spec.prefixes, (p) => p.prefix === known.prefix)
		if (Option.isNone(supported)) {
			return {
				_tag: "Rejected",
				warning: `${source} source does not support ${known.prefix}* group by: ${raw}`,
			}
		}
		return { _tag: "Prefixed", token: supported.value.token, bucket: supported.value.bucket, key }
	}

	const resolved = Rec.has(spec.aliases, token) ? spec.aliases[token] : undefined
	if (resolved === undefined) {
		return { _tag: "Rejected", warning: `Unsupported ${source} group by ignored: ${raw}` }
	}
	return { _tag: "Literal", token: resolved }
}

function resolveTracesGroupByToken(
	raw: string,
	filters: TracesFilterAccumulator,
	warnings: string[],
): TracesGroupByKey | null {
	const resolution = resolveGroupByToken("traces", GROUP_BY_ALIASES.traces, raw)
	switch (resolution._tag) {
		case "Empty":
			return null
		case "Rejected":
			warnings.push(resolution.warning)
			return null
		case "Literal":
			return resolution.token
		case "Prefixed":
			// The spec holds one resource key and an array of span attribute keys.
			if (resolution.bucket === "resourceAttributeKeys") {
				const current = filters.groupByResourceAttributeKey
				if (current !== undefined && current !== resolution.key) {
					warnings.push(singleGroupKeyWarning("Traces", RESOURCE_PREFIX.prefix, resolution.key))
					return null
				}
				filters.groupByResourceAttributeKey = resolution.key
				return resolution.token
			}
			if (!filters.groupByAttributeKeys) filters.groupByAttributeKeys = []
			filters.groupByAttributeKeys.push(resolution.key)
			return resolution.token
	}
}

function resolveLogsGroupByToken(
	raw: string,
	filters: LogsFilterAccumulator,
	warnings: string[],
): LogsGroupByKey | null {
	const resolution = resolveGroupByToken("logs", GROUP_BY_ALIASES.logs, raw)
	switch (resolution._tag) {
		case "Empty":
			return null
		case "Rejected":
			warnings.push(resolution.warning)
			return null
		case "Literal":
			return resolution.token
		case "Prefixed": {
			// The logs spec holds one key per kind.
			const [field, prefix] =
				resolution.token === "resource_attribute"
					? (["groupByResourceAttributeKey", RESOURCE_PREFIX.prefix] as const)
					: (["groupByAttributeKey", ATTRIBUTE_PREFIX.prefix] as const)
			const current = filters[field]
			if (current !== undefined && current !== resolution.key) {
				warnings.push(singleGroupKeyWarning("Logs", prefix, resolution.key))
				return null
			}
			filters[field] = resolution.key
			return resolution.token
		}
	}
}

// Shared resolveGroupBy — used by both the dashboard query builder and the
// alerting compiler so they interpret raw user tokens (`service.name`,
// `attr.<key>`, …) identically.

export interface ResolvedGroupBy {
	/** Internal QuerySpec groupBy tokens (e.g. "service", "span_name", "attribute"). */
	readonly tokens: ReadonlyArray<string>
	/** Span/metric attribute keys referenced via `attr.<key>` group-by tokens. */
	readonly attributeKeys: ReadonlyArray<string>
	/** Resource attribute keys referenced via `resource.<key>` group-by tokens. */
	readonly resourceAttributeKeys: ReadonlyArray<string>
	/** Warnings emitted while resolving (unsupported tokens, malformed input). */
	readonly warnings: ReadonlyArray<string>
}

export function resolveGroupBy(
	source: QueryBuilderDataSource,
	rawTokens: ReadonlyArray<string>,
): ResolvedGroupBy {
	const tokens: string[] = []
	const attributeKeys: string[] = []
	const resourceAttributeKeys: string[] = []
	const warnings: string[] = []
	const seenTokens = new Set<string>()
	const seenAttrKeys = new Set<string>()
	const seenResourceKeys = new Set<string>()

	for (const raw of rawTokens) {
		const resolution = resolveGroupByToken(source, GROUP_BY_ALIASES[source], raw)
		switch (resolution._tag) {
			case "Empty":
				continue
			case "Rejected":
				warnings.push(resolution.warning)
				continue
			case "Prefixed": {
				const seenKeys = resolution.bucket === "attributeKeys" ? seenAttrKeys : seenResourceKeys
				const keys = resolution.bucket === "attributeKeys" ? attributeKeys : resourceAttributeKeys
				if (!seenKeys.has(resolution.key)) {
					seenKeys.add(resolution.key)
					keys.push(resolution.key)
				}
				break
			}
			case "Literal":
				break
		}
		if (!seenTokens.has(resolution.token)) {
			seenTokens.add(resolution.token)
			tokens.push(resolution.token)
		}
	}

	return { tokens, attributeKeys, resourceAttributeKeys, warnings }
}

function buildTracesSpecFilters(acc: TracesFilterAccumulator): Record<string, unknown> | undefined {
	const filters: Record<string, unknown> = {}

	if (acc.serviceName) filters.serviceName = acc.serviceName
	if (acc.spanName) filters.spanName = acc.spanName
	if (acc.rootSpansOnly) filters.rootSpansOnly = acc.rootSpansOnly
	// Tri-state: `has_error = false` must survive as an explicit filter (only
	// non-errored spans), not collapse into "no filter".
	if (acc.errorsOnly != null) filters.errorsOnly = acc.errorsOnly
	if (acc.environments !== undefined && acc.environments.length > 0) filters.environments = acc.environments
	if (acc.commitShas !== undefined && acc.commitShas.length > 0) filters.commitShas = acc.commitShas
	if (acc.minDurationMs != null) filters.minDurationMs = acc.minDurationMs
	if (acc.maxDurationMs != null) filters.maxDurationMs = acc.maxDurationMs
	if (acc.matchModes) filters.matchModes = acc.matchModes
	if (acc.excludedServiceNames !== undefined && acc.excludedServiceNames.length > 0)
		filters.excludedServiceNames = acc.excludedServiceNames
	if (acc.excludedSpanNames !== undefined && acc.excludedSpanNames.length > 0)
		filters.excludedSpanNames = acc.excludedSpanNames
	if (acc.excludedEnvironments !== undefined && acc.excludedEnvironments.length > 0)
		filters.excludedEnvironments = acc.excludedEnvironments
	if (acc.excludedCommitShas !== undefined && acc.excludedCommitShas.length > 0)
		filters.excludedCommitShas = acc.excludedCommitShas
	if (acc.groupByAttributeKeys !== undefined && acc.groupByAttributeKeys.length > 0)
		filters.groupByAttributeKeys = acc.groupByAttributeKeys
	if (acc.groupByResourceAttributeKey) filters.groupByResourceAttributeKey = acc.groupByResourceAttributeKey
	if (acc.attributeFilters.length > 0) filters.attributeFilters = acc.attributeFilters
	if (acc.resourceAttributeFilters.length > 0)
		filters.resourceAttributeFilters = acc.resourceAttributeFilters

	return Rec.keys(filters).length > 0 ? filters : undefined
}

function dedupeGroupByKeys<T extends string>(keys: readonly T[]): T[] {
	const seen = new Set<T>()
	const result: T[] = []
	for (const key of keys) {
		if (seen.has(key)) continue
		seen.add(key)
		result.push(key)
	}
	return result
}

export function buildTimeseriesQuerySpec(query: QueryBuilderQueryDraftPayload): BuildSpecResult {
	const warnings: string[] = []
	const {
		clauses,
		groups,
		warnings: parseWarnings,
	} = parseWhereClause(query.whereClause ?? "", {
		// Only the sources that lower groups ask for them. Any other source gets the
		// parser's "unsupported clause" warning, so a group is never dropped silently.
		orGroups:
			query.dataSource === "traces" || query.dataSource === "logs" || query.dataSource === "metrics",
	})
	for (const w of parseWarnings) warnings.push(w.message)

	const stepInterval = query.stepInterval ?? ""
	const bucketSeconds = parseBucketSeconds(stepInterval)
	if (Str.trim(stepInterval) && bucketSeconds === undefined) {
		warnings.push("Invalid step interval ignored; auto interval will be used")
	}

	// Opt-in top-N series cap. Parsed from the builder's string field; a blank,
	// zero, negative, or non-integer value disables the cap.
	const seriesLimitRaw = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(query.seriesLimit), Str.trim),
	)
	const seriesLimitParsed = seriesLimitRaw ? Number.parseInt(seriesLimitRaw, 10) : Number.NaN
	const seriesLimit =
		Number.isInteger(seriesLimitParsed) && seriesLimitParsed > 0 ? seriesLimitParsed : undefined
	if (seriesLimitRaw && seriesLimit === undefined) {
		warnings.push("Invalid series limit ignored; all series will be fetched")
	}

	if (query.dataSource === "traces") {
		// A non-empty `valueField` (e.g. "attr.result.rowCount") switches the query
		// into numeric-attribute aggregation mode: `aggregation` becomes a numeric
		// function over that span attribute instead of a duration-based metric.
		const numericValueField = Str.trim(query.valueField ?? "")
		const isNumericAggregation = numericValueField.length > 0

		if (isNumericAggregation) {
			if (!ALLOWED_TRACES_NUMERIC_AGGREGATIONS.has(query.aggregation)) {
				return {
					query: null,
					warnings,
					error: `Numeric-attribute aggregation requires one of ${Arr.join(TRACES_NUMERIC_AGGREGATIONS, "/")} (got: ${query.aggregation})`,
				}
			}
		} else {
			if (!ALLOWED_AGGREGATIONS.traces.has(query.aggregation)) {
				return {
					query: null,
					warnings,
					// Bare `p95` is the common miss: it is only valid with a
					// `valueField`, and the duration percentile is `p95_duration`.
					error: `Unsupported traces metric: ${query.aggregation}. Valid: ${Arr.join([...ALLOWED_AGGREGATIONS.traces], ", ")}${ALLOWED_TRACES_NUMERIC_AGGREGATIONS.has(query.aggregation) ? ` — \`${query.aggregation}\` is a numeric-attribute aggregation and requires \`valueField\`` : ""}`,
				}
			}
		}

		// Preserve attribute-key case (ClickHouse Map keys are case-sensitive); only
		// strip a leading `attr.` prefix if present.
		const numericAttributeKey = isNumericAggregation
			? Str.trim(Str.replace(/^attr\./i, "")(numericValueField))
			: ""
		if (isNumericAggregation && !numericAttributeKey) {
			return {
				query: null,
				warnings,
				error: "valueField must reference a span attribute, e.g. attr.result.rowCount",
			}
		}
		if (numericAttributeKey.length > TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH) {
			return {
				query: null,
				warnings,
				error: `valueField attribute key is ${numericAttributeKey.length} characters; the limit is ${TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH}`,
			}
		}

		const emptyTraces: TracesFilterAccumulator = { attributeFilters: [], resourceAttributeFilters: [] }
		const filters = Arr.reduce(
			groups,
			Arr.reduce(clauses, emptyTraces, (acc, clause) => applyTracesClause(acc, clause, warnings)),
			(acc, group) => applyOrGroup(acc, group, applyTracesClause, emptyTraces, "Traces", warnings),
		)

		const groupByKeys: TracesGroupByKey[] = []
		if (query.addOns?.groupBy && query.groupBy !== undefined && query.groupBy.length > 0) {
			for (const raw of query.groupBy ?? []) {
				const resolved = resolveTracesGroupByToken(raw, filters, warnings)
				if (resolved) groupByKeys.push(resolved)
			}
		}

		const groupBy = groupByKeys.length > 0 ? dedupeGroupByKeys(groupByKeys) : undefined

		if (
			groupByKeys.includes("attribute") &&
			(filters.groupByAttributeKeys === undefined || filters.groupByAttributeKeys.length === 0) &&
			!filters.groupByResourceAttributeKey
		) {
			return {
				query: null,
				warnings,
				error: "groupBy=attribute requires attr.<key> or resource.<key> in Group By",
			}
		}

		const specFilters = buildTracesSpecFilters(filters)
		const finalFilters = isNumericAggregation
			? {
					...specFilters,
					numericAggregation: {
						key: numericAttributeKey,
						fn: query.aggregation as TracesNumericAggregationFn,
					},
				}
			: specFilters

		return {
			query: {
				kind: "timeseries",
				source: "traces",
				// Numeric-attribute aggregations carry `metric: "count"` (still a useful
				// sample count); the charted value comes from `filters.numericAggregation`.
				metric: isNumericAggregation ? "count" : (query.aggregation as TracesMetric),
				groupBy,
				filters: finalFilters,
				bucketSeconds,
				seriesLimit,
			},
			warnings,
			error: null,
		}
	}

	if (query.dataSource === "logs") {
		if (!ALLOWED_AGGREGATIONS.logs.has(query.aggregation)) {
			return {
				query: null,
				warnings,
				error: `Logs source currently supports only ${Arr.join([...ALLOWED_AGGREGATIONS.logs], "/")} metric (got: ${query.aggregation})`,
			}
		}

		const emptyLogs: LogsFilterAccumulator = { attributeFilters: [], resourceAttributeFilters: [] }
		const filters = Arr.reduce(
			groups,
			Arr.reduce(clauses, emptyLogs, (acc, clause) => applyLogsClause(acc, clause, warnings)),
			(acc, group) => applyOrGroup(acc, group, applyLogsClause, emptyLogs, "Logs", warnings),
		)

		const logsGroupByKeys: LogsGroupByKey[] = []
		if (query.addOns?.groupBy && query.groupBy !== undefined && query.groupBy.length > 0) {
			for (const raw of query.groupBy ?? []) {
				const resolved = resolveLogsGroupByToken(raw, filters, warnings)
				if (resolved) logsGroupByKeys.push(resolved)
			}
		}

		const groupBy = logsGroupByKeys.length > 0 ? dedupeGroupByKeys(logsGroupByKeys) : undefined

		return {
			query: {
				kind: "timeseries",
				source: "logs",
				metric: "count",
				groupBy,
				filters: buildLogsSpecFilters(filters),
				bucketSeconds,
				seriesLimit,
			},
			warnings,
			error: null,
		}
	}

	if (query.dataSource === "product_events") {
		if (!ALLOWED_AGGREGATIONS.product_events.has(query.aggregation)) {
			return {
				query: null,
				warnings,
				error: `Unsupported product events aggregation: ${query.aggregation}. Valid: ${Arr.join([...ALLOWED_AGGREGATIONS.product_events], ", ")}`,
			}
		}

		const initialFilters: ProductEventsFilterAccumulator = {
			attributeFilters: [],
			userPropertyFilters: [],
			groupPropertyFilters: [],
		}
		const filters = Arr.reduce(clauses, initialFilters, (acc, clause) =>
			applyProductEventsClause(acc, clause, warnings),
		)

		const groupByKeys: ProductEventsGroupByKey[] = []
		if (query.addOns?.groupBy && query.groupBy !== undefined && query.groupBy.length > 0) {
			for (const raw of query.groupBy ?? []) {
				const resolved = resolveProductEventsGroupByToken(raw, filters, warnings)
				if (resolved) groupByKeys.push(resolved)
			}
		}
		const groupBy = groupByKeys.length > 0 ? dedupeGroupByKeys(groupByKeys) : undefined

		return {
			query: {
				kind: "timeseries",
				source: "product_events",
				metric: query.aggregation as ProductEventsMetric,
				groupBy,
				filters: buildProductEventsSpecFilters(filters),
				bucketSeconds,
				seriesLimit,
			},
			warnings,
			error: null,
		}
	}

	if (!ALLOWED_AGGREGATIONS.metrics.has(query.aggregation)) {
		return {
			query: null,
			warnings,
			error: `Unsupported metrics aggregation: ${query.aggregation}. Valid: ${Arr.join([...ALLOWED_AGGREGATIONS.metrics], ", ")}`,
		}
	}

	if (!query.metricName) {
		return {
			query: null,
			warnings,
			error: "Metric source requires a metric name",
		}
	}

	// The engine refuses it too; failing here keeps such a draft from being saved.
	if (
		query.aggregation === "latest" &&
		(query.metricType === "histogram" || query.metricType === "exponential_histogram")
	) {
		return {
			query: null,
			warnings,
			error: "Histogram metrics do not support latest; use avg, sum, min, max or count",
		}
	}

	const emptyMetrics: MetricsFilterAccumulator = {
		metricName: query.metricName,
		metricType: query.metricType ?? "gauge",
		attributeFilters: [],
		resourceAttributeFilters: [],
	}
	const metricsFilters = Arr.reduce(
		groups,
		Arr.reduce(clauses, emptyMetrics, (acc, clause) => applyMetricsClause(acc, clause, warnings)),
		(acc, group) => applyOrGroup(acc, group, applyMetricsClause, emptyMetrics, "Metrics", warnings),
	)

	const resolvedGroupBy = query.addOns?.groupBy
		? resolveGroupBy("metrics", query.groupBy ?? [])
		: { tokens: [], attributeKeys: [], resourceAttributeKeys: [], warnings: [] }
	warnings.push(...resolvedGroupBy.warnings)
	// The key budget is spent in the order the draft lists its fields, whatever their kind.
	const orderedKeys = Arr.flatMap(query.addOns?.groupBy ? (query.groupBy ?? []) : [], (raw) => {
		const one = resolveGroupBy("metrics", [raw])
		return [
			...Arr.map(one.attributeKeys, (key) => ({ kind: "attr" as const, key })),
			...Arr.map(one.resourceAttributeKeys, (key) => ({ kind: "resource" as const, key })),
		]
	})
	const uniqueKeys = Arr.dedupeWith(orderedKeys, (a, b) => a.kind === b.kind && a.key === b.key)
	const kept = Arr.take(uniqueKeys, MAX_METRICS_GROUP_BY_KEYS)
	const dropped = Arr.drop(uniqueKeys, MAX_METRICS_GROUP_BY_KEYS)
	const attributeKeys = Arr.filterMap(kept, (k) =>
		k.kind === "attr" ? Result.succeed(k.key) : Result.failVoid,
	)
	const resourceKeys = Arr.filterMap(kept, (k) =>
		k.kind === "resource" ? Result.succeed(k.key) : Result.failVoid,
	)
	if (dropped.length > 0) {
		warnings.push(
			`Metrics queries group by at most ${MAX_METRICS_GROUP_BY_KEYS} attribute keys; ignoring ${Arr.join(
				Arr.map(dropped, (k) => `${k.kind}.${k.key}`),
				", ",
			)}`,
		)
	}
	const groupByTokens = Arr.filter(
		resolvedGroupBy.tokens,
		(token) =>
			(token !== "attribute" || attributeKeys.length > 0) &&
			(token !== "resource_attribute" || resourceKeys.length > 0),
	)
	const groupBy: ReadonlyArray<string> | undefined = groupByTokens.length > 0 ? groupByTokens : undefined
	if (Arr.isArrayNonEmpty(attributeKeys)) {
		metricsFilters.groupByAttributeKey = attributeKeys[0]
		metricsFilters.groupByAttributeKeys = [...attributeKeys]
	}
	if (Arr.isArrayNonEmpty(resourceKeys)) {
		metricsFilters.groupByResourceAttributeKey = resourceKeys[0]
		metricsFilters.groupByResourceAttributeKeys = [...resourceKeys]
	}

	const {
		attributeFilters: metricsAttributeFilters,
		resourceAttributeFilters: metricsResourceFilters,
		...metricsSpecFilters
	} = metricsFilters
	// Optional like the spec's own filter fields, so the `QuerySpec` conversion below stays comparable.
	const specFilters: Omit<MetricsFilterAccumulator, "attributeFilters" | "resourceAttributeFilters"> & {
		readonly attributeFilters?: ReadonlyArray<AccumulatedAttributeFilter> | undefined
		readonly resourceAttributeFilters?: ReadonlyArray<AccumulatedAttributeFilter> | undefined
	} = {
		...metricsSpecFilters,
		...(metricsAttributeFilters.length > 0 ? { attributeFilters: metricsAttributeFilters } : undefined),
		...(metricsResourceFilters.length > 0
			? { resourceAttributeFilters: metricsResourceFilters }
			: undefined),
	}

	return {
		query: {
			kind: "timeseries",
			source: "metrics",
			metric: query.aggregation as MetricsMetric,
			...Option.match(Option.fromUndefinedOr(query.spaceAggregation), {
				onNone: () => undefined,
				onSome: (spaceAggregation) => ({ spaceAggregation }),
			}),
			groupBy,
			filters: specFilters,
			bucketSeconds,
			seriesLimit,
		} as QuerySpec,
		warnings,
		error: null,
	}
}

/**
 * Rows to fetch for a breakdown that collapses its long tail into an "Other"
 * bucket, when the author set no explicit limit.
 *
 * The warehouse default is 10, which is also roughly what a pie can *draw* — so
 * the chart received exactly the rows it wanted to show and had no idea a tail
 * existed. Its "Other" bucket therefore never fired and the panel silently
 * claimed the top 10 was everything.
 *
 * `LIMIT` only bounds the rows returned, not the scan: the GROUP BY has already
 * aggregated every group, so 50 rows costs the same query as 10. Fetching past
 * what we render is what makes "Other" a real number and lets the legend say how
 * many categories it stands for. Panels that plot every row they receive
 * (funnel, heatmap) keep the warehouse default instead.
 */
export const BREAKDOWN_TAIL_LIMIT = 50

export function buildBreakdownQuerySpec(
	query: QueryBuilderQueryDraftPayload,
	options?: { defaultLimit?: number },
): BuildSpecResult {
	const timeseriesResult = buildTimeseriesQuerySpec(query)
	if (!timeseriesResult.query) return timeseriesResult

	const spec = timeseriesResult.query
	if (spec.kind !== "timeseries") return timeseriesResult

	const groupByArray: ReadonlyArray<string> = spec.groupBy ?? []
	const breakdownGroupBy = Option.getOrElse(
		Arr.findFirst(groupByArray, (g) => g !== "none"),
		() => "",
	)
	if (!breakdownGroupBy) {
		return {
			query: null,
			warnings: timeseriesResult.warnings,
			error: "Breakdown requires a non-none group-by field",
		}
	}

	// A logs breakdown reads one key, so the second of an attr. and resource. pair is named.
	const droppedLogsKey =
		spec.source === "logs" &&
		Arr.contains(groupByArray, "attribute") &&
		Arr.contains(groupByArray, "resource_attribute")
			? breakdownGroupBy === "attribute"
				? `resource.${spec.filters?.groupByResourceAttributeKey ?? ""}`
				: `attr.${spec.filters?.groupByAttributeKey ?? ""}`
			: undefined
	// By what each token resolves to: `all` groups by nothing, a rejected one has its own warning,
	// and two spellings of one field are the same field.
	const fields = Arr.flatMap(query.groupBy ?? [], (raw) => {
		const resolution = resolveGroupByToken(spec.source, GROUP_BY_ALIASES[spec.source], raw)
		if (resolution._tag === "Prefixed") return [{ raw, field: `${resolution.token}.${resolution.key}` }]
		return resolution._tag === "Literal" && resolution.token !== "none"
			? [{ raw, field: String(resolution.token) }]
			: []
	})
	// So does every other breakdown: the first field stands, the rest are named.
	const dropped =
		droppedLogsKey === undefined && Arr.filter(groupByArray, (g) => g !== "none").length > 1
			? Arr.map(
					Arr.drop(
						Arr.dedupeWith(fields, (a, b) => a.field === b.field),
						1,
					),
					({ raw }) => raw,
				)
			: []
	const warnings = [
		...timeseriesResult.warnings,
		...(droppedLogsKey === undefined
			? []
			: [`A logs breakdown groups by one attribute key; ignoring ${droppedLogsKey}`]),
		...(dropped.length === 0
			? []
			: [`A breakdown groups by one field; ignoring ${Arr.join(dropped, ", ")}`]),
	]

	const limitRaw = query.addOns?.limit ? Str.trim(query.limit ?? "") : ""
	const parsedLimit = limitRaw ? Number.parseInt(limitRaw, 10) : undefined
	const limit =
		parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0 && parsedLimit <= 100
			? parsedLimit
			: options?.defaultLimit

	return {
		query: {
			kind: "breakdown" as const,
			source: spec.source,
			metric: (spec as { metric: string }).metric,
			// The pie must combine series the way the chart beside it does.
			...("spaceAggregation" in spec && spec.spaceAggregation !== undefined
				? { spaceAggregation: spec.spaceAggregation }
				: undefined),
			groupBy: breakdownGroupBy,
			filters: (spec as { filters?: unknown }).filters,
			limit,
		} as QuerySpec,
		warnings,
		error: null,
	}
}

export function buildListQuerySpec(
	query: QueryBuilderQueryDraftPayload,
	limit?: number,
	columns?: string[],
): BuildSpecResult {
	// Reuse the timeseries spec builder to parse the where clause into filters
	const timeseriesResult = buildTimeseriesQuerySpec(query)
	if (!timeseriesResult.query) return timeseriesResult

	const spec = timeseriesResult.query
	if (spec.kind !== "timeseries") return timeseriesResult

	return {
		query: {
			kind: "list" as const,
			source: spec.source,
			filters: (spec as { filters?: unknown }).filters,
			limit,
			...(columns !== undefined && columns.length > 0 ? { columns } : undefined),
		} as QuerySpec,
		warnings: timeseriesResult.warnings,
		error: null,
	}
}

const FILTER_MODE_TO_DISPLAY: Record<string, string> = {
	equals: "=",
	gt: ">",
	gte: ">=",
	lt: "<",
	lte: "<=",
	contains: "contains",
} satisfies Record<string, string>

interface FormattableAttrFilter {
	key: string
	value?: string
	mode: string
	negated?: boolean
	or?: ReadonlyArray<FormattableAttrFilter>
}

/** A traces filter key as typed: a span field bare, an attribute under one `attr.` (the parser adds the escape back). */
const spanClauseKey = (key: string): string =>
	Option.isSome(spanFieldOf(key)) ? key : `attr.${attributeOfFilterKey(key)}`

const attributeClauseKey = (key: string): string => `attr.${key}`
const resourceClauseKey = (key: string): string => `resource.${key}`

function formatAttrFilterClause(clauseKeyOf: (key: string) => string, af: FormattableAttrFilter): string {
	const clauseKey = clauseKeyOf(af.key)
	if (af.or !== undefined && af.or.length > 0) {
		const { or, ...first } = af
		return `(${Arr.join(
			Arr.map([first, ...or], (member) => formatAttrFilterClause(clauseKeyOf, member)),
			" OR ",
		)})`
	}
	if (af.mode === "exists") {
		return `${clauseKey} ${af.negated ? "!exists" : "exists"}`
	}
	if (af.mode === "contains") {
		return `${clauseKey} ${af.negated ? "!contains" : "contains"} ${quoteWhereValue(af.value ?? "")}`
	}
	if (af.mode === "has") {
		return `${clauseKey} ${af.negated ? "!has" : "has"} ${quoteWhereValue(af.value ?? "")}`
	}
	// `negated` only ever pairs with `equals` here (operatorToAttrFilter never
	// negates the numeric comparators), so render it as `!=`.
	const op = af.negated && af.mode === "equals" ? "!=" : (FILTER_MODE_TO_DISPLAY[af.mode] ?? "=")
	return `${clauseKey} ${op} ${quoteWhereValue(af.value ?? "")}`
}

function stringList(value: unknown): string[] {
	return Arr.isArray(value) ? Arr.filter(value, (item): item is string => typeof item === "string") : []
}

export function formatFiltersAsWhereClause(params: Record<string, unknown>): string {
	const filters =
		params.filters && typeof params.filters === "object"
			? (params.filters as Record<string, unknown>)
			: {}
	const matchModes =
		filters.matchModes && typeof filters.matchModes === "object"
			? (filters.matchModes as Record<string, unknown>)
			: {}

	const clauses: string[] = []
	// Span fields and the `attr.` escape exist on traces only: logs and metrics keys are written as stored.
	const spanKeys = params.source !== "logs" && params.source !== "metrics"

	function scalar(clauseKey: string, value: unknown, contains = false) {
		if (typeof value === "string" && Str.trim(value)) {
			clauses.push(`${clauseKey} ${contains ? "contains" : "="} ${quoteWhereValue(Str.trim(value))}`)
		}
	}

	function excluded(clauseKey: string, value: unknown) {
		for (const item of stringList(value)) clauses.push(`${clauseKey} != ${quoteWhereValue(item)}`)
	}

	scalar("service.name", filters.serviceName, matchModes.serviceName === "contains")
	scalar("span.name", filters.spanName, matchModes.spanName === "contains")
	scalar("severity", filters.severity)
	scalar("body", filters.search, true)

	if (filters.rootSpansOnly === true) {
		clauses.push("root_only = true")
	}

	if (typeof filters.errorsOnly === "boolean") {
		clauses.push(`has_error = ${String(filters.errorsOnly)}`)
	}

	const environments = stringList(filters.environments)
	if (environments.length > 0) {
		const contains = matchModes.deploymentEnv === "contains" && environments.length === 1
		clauses.push(
			`deployment.environment ${contains ? "contains" : "="} ${quoteWhereValue(Arr.join(environments, ","))}`,
		)
	}

	const commitShas = stringList(filters.commitShas)
	if (commitShas.length > 0) {
		clauses.push(`vcs.ref.head.revision = ${quoteWhereValue(Arr.join(commitShas, ","))}`)
	}

	if (typeof filters.minDurationMs === "number") {
		clauses.push(`min_duration_ms = ${String(filters.minDurationMs)}`)
	}

	if (typeof filters.maxDurationMs === "number") {
		clauses.push(`max_duration_ms = ${String(filters.maxDurationMs)}`)
	}

	excluded("service.name", filters.excludedServiceNames)
	excluded("span.name", filters.excludedSpanNames)
	excluded("severity", filters.excludedSeverities)
	excluded("deployment.environment", filters.excludedEnvironments)
	excluded("vcs.ref.head.revision", filters.excludedCommitShas)

	if (Arr.isArray(filters.attributeFilters)) {
		for (const af of filters.attributeFilters as Array<FormattableAttrFilter>) {
			clauses.push(formatAttrFilterClause(spanKeys ? spanClauseKey : attributeClauseKey, af))
		}
	}

	if (Arr.isArray(filters.resourceAttributeFilters)) {
		for (const rf of filters.resourceAttributeFilters as Array<FormattableAttrFilter>) {
			clauses.push(formatAttrFilterClause(resourceClauseKey, rf))
		}
	}

	return Arr.join(clauses, " AND ")
}
