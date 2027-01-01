import { McpInvalidInputError, McpQueryBudgetError, McpQueryError, type McpToolRegistrar } from "./types"
import { describeInvalidQuerySpec, resolveTokenAliases, tokensFor } from "../lib/query-spec-tokens"
import { filterListArg, traceEnvironmentArgs } from "./trace-search-args"
import {
	Number as Num,
	Clock,
	Effect,
	Option,
	Result,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { CurrentMcpTenant } from "../tenant"
import { QueryEngineService } from "@maple/backend-core/warehouse/QueryEngineService"
import {
	type MetricDeclaredUnit,
	metricDeclaredUnit,
	productEventsTotal,
} from "@maple/query-engine/observability"
import { withTenantExecutor } from "../lib/query-warehouse"
import { orFallback } from "../lib/fallback"
import { sessionRetentionNote } from "../lib/product-identity"
import { readHorizonDays } from "../lib/read-horizon"
import { maxBreakdownRangeSeconds, parseWarehouseDateTime, warehouseDateTime } from "@maple/query-engine"
import {
	defaultSpaceAggregation,
	MetricsMetric,
	MetricsSpaceAggregation,
	MetricType,
	QueryEngineExecuteRequest,
	QuerySpec,
} from "@maple/domain/query-engine"
import { describeQuerySpecDecodeError } from "@maple/domain/query-engine"
import { PRODUCT_EVENTS_NUMERIC_METRICS, ProductEventKind } from "@maple/domain/query-engine"
import { QueryDataOutput } from "@maple/mcp-outputs"
import type { QueryDataUnit } from "@maple/mcp-outputs/structured-types"
import {
	bucketLabels,
	formatMetricValue,
	inferQueryDataUnit,
	metricValueUnit,
	PARTIAL_BUCKET_NOTE,
} from "../lib/format-query-result"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import { formatNumber, untrustedName } from "../lib/format"
import * as P from "../lib/params"
import { LOG_SEVERITIES } from "./search-logs"
import { doc, type NextCall, type ToolDoc } from "../lib/tool-doc"
import { QUERY_BUILDER_DATA_SOURCES, type QueryResultContract } from "@maple/query-model"
import { knownAttributeKeys, pickAttributeScope, resolveAttributeScope } from "../lib/attribute-scope"
import { emptyResultHints } from "../lib/empty-result-hints"
import {
	ATTRIBUTE_SCOPES,
	AttributeFilterParam,
	engineAttributeFilters,
	MAX_ATTRIBUTE_FILTERS,
	PROPERTY_FILTER_FIELDS,
	propertyFiltersOf,
	type AttributeScope,
	type EngineAttributeFilter,
} from "../lib/attribute-filters"

export { engineAttributeFilters }

const WINDOW = P.timeWindow({ defaultHours: 6 })
/** Product questions are about days and weeks, and events are sparse next to spans. */
const EVENTS_WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24) })

/** The session dimensions a product-event query filters on: parameter name to the engine's filter field. */
const SESSION_FILTERS = {
	country: "country",
	referrer_host: "referrerHost",
	utm_source: "utmSource",
	utm_medium: "utmMedium",
	utm_campaign: "utmCampaign",
	device_type: "deviceType",
	browser: "browserName",
	os: "osName",
} as const
type SessionFilterParam = keyof typeof SESSION_FILTERS
const SESSION_FILTER_PARAMS: ReadonlyArray<SessionFilterParam> = [
	"country",
	"referrer_host",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"device_type",
	"browser",
	"os",
]

/** Metrics that count distinct identities; an event that carries none of that identity counts nothing. */
const DISTINCT_METRICS: ReadonlySet<string> = new Set(["sessions", "persons", "users", "visitors", "groups"])

const isNumericMetric = (metric: string | undefined): boolean =>
	metric !== undefined && Arr.contains(PRODUCT_EVENTS_NUMERIC_METRICS, metric)
/** A predicate and the attribute map it reads. */
export interface ScopedAttributeFilter {
	readonly scope: AttributeScope
	readonly filter: EngineAttributeFilter
}

const decodeQuerySpec = Schema.decodeUnknownEffect(QuerySpec)

type Output = typeof QueryDataOutput.Type

const MAX_BREAKDOWN_LIMIT = 100

const queryDataSchema = Schema.Struct({
	source: P.oneOf(
		QUERY_BUILDER_DATA_SOURCES,
		"'traces' for request/span analysis (latency, errors, throughput); 'logs' for log volume; " +
			"'metrics' for a custom metric (needs metric_name and metric_type from list_metrics); " +
			"'product_events' for track() events, page views and server events (names from list_product_events, properties from explore_attributes source=product_events). " +
			"Signups and accounts in a connected system (Clerk, a database) are data sources: list_data_sources, listed when the org has any.",
	),
	kind: P.oneOf(
		["timeseries", "breakdown"] as const satisfies ReadonlyArray<QueryResultContract>,
		"'timeseries' for how a value changed over time; 'breakdown' for top-N or distribution. " +
			"Pick the right one first rather than calling twice.",
	),
	metric: P.optionalText(
		"Traces: count, avg_duration, p50_duration, p95_duration, p99_duration, error_rate (0-1 ratio; for a count of errors use count with status Error, which error_count is read as), " +
			"apdex (needs apdex_threshold_ms). Logs: count. Product events: count, sessions, persons, users, visitors, groups (distinct accounts), " +
			"or over a numeric property named by value_attribute: sum, avg, min, max, p50, p95, p99. " +
			"Metrics: avg, sum, min, max, count, latest (each series' last value in the bucket; not on a histogram), rate, increase, " +
			"and the percentiles p50, p75, p90, p95, p99 (of a histogram's observations; on a sum or gauge, of each series' samples). " +
			"For counters (sum metrics, Prometheus *_total " +
			"gauges) use increase (total over the window) or rate (per second); both are per-series and " +
			"reset-aware. sum adds raw samples. Default: count, or avg for metrics.",
	),
	space_aggregation: P.optionalOneOf(
		MetricsSpaceAggregation.literals,
		"How the series of one group combine, after `metric` has reduced each series in the bucket (source=metrics, metric_type sum or gauge). " +
			"Default: the same as `metric` for avg, min and max; avg for percentiles; sum for the rest. " +
			"E.g. metric=latest space_aggregation=max is the highest current value across pods. A histogram merges its series' buckets instead",
	),
	group_by: P.optionalText(
		"Traces: service, span_name, status_code, http_method, attribute, resource_attribute. " +
			"Logs: service, severity, attribute, resource_attribute. " +
			"Metrics: service, attribute, resource_attribute. " +
			"Product events: event_name, kind, source, host, page_path, service, group, attribute, user_property and group_property (with property_key), and the event's session: " +
			"country, referrer_host, utm_source, utm_medium, utm_campaign, device_type, browser, os. " +
			"'attribute' and 'resource_attribute' need attribute_key (resource_attribute reads resource keys such as " +
			"k8s.pod.name or deployment.environment; per commit is resource_attribute with attribute_key=vcs.ref.head.revision). " +
			"Timeseries also take 'none' (the default); breakdown defaults to service.",
	),
	...WINDOW.fields,
	start_time: WINDOW.fields.start_time.annotate({
		description:
			"Window start, UTC (YYYY-MM-DD HH:mm:ss). Default: 6 hours before end_time, or 7 days for product_events.",
	}),
	service: P.service(),
	span_name: P.optionalText(
		"Filter by span name (traces only). Exact match first; when nothing matches exactly it is matched as a case-insensitive substring",
	),
	root_spans_only: P.optionalFlag("Only include root spans (traces only)"),
	environments: P.optionalList(
		"Only these deployment environments (traces, logs, metrics; explore_attributes source=services lists them)",
	),
	commit_shas: P.optionalList("Commit SHAs to filter (traces only)"),
	apdex_threshold_ms: P.optionalNumber("Apdex threshold in ms (traces only; needed for metric=apdex)"),
	severity: P.optionalOneOf(LOG_SEVERITIES, "Only this log severity (logs only)"),
	event_name: P.optionalList("Only these event names (product_events only)"),
	event_kind: Schema.optional(Schema.Array(ProductEventKind)).annotate({
		description: "Only these event kinds (product_events only)",
	}),
	host: P.optionalText("Only events fired on this site host (product_events only)"),
	page_path: P.optionalText("Only events fired on this page path (product_events only)"),
	value_attribute: P.optionalText(
		"The numeric property a sum, avg, min, max, p50, p95 or p99 metric reads, e.g. amount (product_events only). Events without a number there are left out",
	),
	country: P.optionalText(
		"Only events from sessions in this country, two-letter ISO code (product_events only; like every session filter below it leaves out server-side events, which have no session)",
	),
	referrer_host: P.optionalText("Only events from sessions referred by this host (product_events only)"),
	utm_source: P.optionalText("Only events from sessions carrying this utm_source (product_events only)"),
	utm_medium: P.optionalText("Only events from sessions carrying this utm_medium (product_events only)"),
	utm_campaign: P.optionalText(
		"Only events from sessions carrying this utm_campaign (product_events only)",
	),
	device_type: P.optionalText(
		"Only events from sessions on this device type: desktop, mobile or tablet (product_events only)",
	),
	browser: P.optionalText("Only events from sessions in this browser, e.g. Chrome (product_events only)"),
	os: P.optionalText("Only events from sessions on this operating system (product_events only)"),
	metric_name: P.optionalText("The metric, from list_metrics (source=metrics only)"),
	metric_type: P.optionalOneOf(MetricType.literals, "Type of `metric_name`, as list_metrics reports it"),
	attribute_key: P.optionalText(
		"Attribute to filter on, or to group by with group_by=attribute. Span (or log/metric label) and resource attributes both work; the scope is resolved automatically",
	),
	attribute_value: P.optionalText(
		"Exact value for attribute_key. Also applies when grouping by the same key",
	),
	attribute_scope: P.optionalOneOf(
		ATTRIBUTE_SCOPES,
		"Where attribute_key lives: 'span' (span, log or metric-datapoint attributes) or 'resource' (deployment.environment, k8s.pod.name...). Resolved from the known keys when omitted",
	),
	attribute_filters: P.optionalJson(
		Schema.Array(AttributeFilterParam),
		`More attribute conditions, AND-ed with each other and with attribute_key/attribute_value: a JSON array of up to ${MAX_ATTRIBUTE_FILTERS} {key, value}. ` +
			"`mode` is equals (the default), contains, has (the attribute holds a JSON array and `value` is one of its elements), exists (no value), gt, gte, lt, lte (a numeric value), or in (with `values`, an array of strings, in place of `value`); `negated: true` inverts it; `scope` is span or resource, resolved from the known keys when omitted. " +
			'Example: [{"key":"http.route","value":"/checkout"},{"key":"http.response.status_code","mode":"gte","value":"500"}]',
	),
	...PROPERTY_FILTER_FIELDS,
	property_key: P.optionalText(
		"The user or account property group_by=user_property or group_by=group_property splits by, e.g. plan (product_events only). Keys from explore_attributes source=user_properties or group_properties",
	),
	bucket_seconds: P.optionalNumber("Bucket width in seconds (timeseries only; auto-computed when omitted)"),
	limit: P.limit({ default: 10, max: MAX_BREAKDOWN_LIMIT, description: "Max rows of a breakdown" }),
})

type Params = typeof queryDataSchema.Type

const queryDataDescription =
	"Aggregate traces, logs, metrics or product events into a timeseries or a top-N breakdown without writing SQL: " +
	"one metric, one group_by, and filters on service, environment and attributes (attribute_filters takes several). " +
	"For anything else (several group keys, conditional aggregates, text matching, joins) use run_sql; " +
	"for errors prefer find_errors and error_detail. Applied defaults are listed in the result. " +
	"A traces breakdown by span_name or attribute reads raw spans: set `service` and keep the window short " +
	"(a window too large is narrowed, with a note). For endpoint volume over days use route_usage."

/** Default metric/group_by per source, as `[default, available]` for the decisions list. */
const DEFAULT_METRIC = {
	traces: ["count", "count, avg_duration, p50_duration, p95_duration, p99_duration, error_rate, apdex"],
	logs: ["count", "count"],
	product_events: [
		"count",
		"count, sessions, persons, users, visitors, groups, and sum, avg, min, max, p50, p95, p99 with value_attribute",
	],
	metrics: ["avg", "avg, sum, min, max, count, latest, rate, increase, p50, p75, p90, p95, p99"],
} as const

const DEFAULT_GROUP_BY = {
	traces: {
		timeseries: ["none", "service, span_name, status_code, http_method, attribute, none"],
		breakdown: ["service", "service, span_name, status_code, http_method, attribute"],
	},
	logs: {
		timeseries: ["none", "service, severity, attribute, resource_attribute, none"],
		breakdown: ["service", "service, severity, attribute, resource_attribute"],
	},
	product_events: {
		timeseries: [
			"none",
			"event_name, kind, source, host, page_path, service, group, attribute, user_property, group_property, country, referrer_host, utm_source, utm_medium, utm_campaign, device_type, browser, os, none",
		],
		breakdown: [
			"event_name",
			"event_name, kind, source, host, page_path, service, group, attribute, user_property, group_property, country, referrer_host, utm_source, utm_medium, utm_campaign, device_type, browser, os",
		],
	},
	metrics: {
		timeseries: ["none", "service, attribute, resource_attribute, none"],
		breakdown: ["service", "service, attribute, resource_attribute"],
	},
} as const

/** No rows, or a timeseries whose every value is zero: the filters matched nothing. */
export const isEmptyResult = (result: Output["result"]): boolean =>
	result.kind === "breakdown"
		? result.data.length === 0
		: Arr.every(result.data, (point) => Arr.every(Rec.values(point.series), (value) => value === 0))

/** No group reported in any bucket. A measured 0 (an error rate, an apdex) is an answer, not this. */
export const matchedNoRows = (result: Output["result"]): boolean =>
	result.kind === "breakdown"
		? result.data.length === 0
		: Arr.every(result.data, (point) => Rec.isEmptyRecord(point.series))

/** The filters only some sources read, and those sources. */
const FILTER_SOURCES = {
	span_name: ["traces"],
	root_spans_only: ["traces"],
	commit_shas: ["traces"],
	apdex_threshold_ms: ["traces"],
	severity: ["logs"],
	environments: ["traces", "logs", "metrics"],
	event_name: ["product_events"],
	event_kind: ["product_events"],
	host: ["product_events"],
	page_path: ["product_events"],
	metric_name: ["metrics"],
	metric_type: ["metrics"],
} as const satisfies Partial<Record<keyof Params, ReadonlyArray<Params["source"]>>>

const isSet = (value: Params[keyof Params]): boolean =>
	value !== undefined && value !== false && value !== "" && !(Arr.isArray(value) && value.length === 0)

/** The first filter the source does not read: dropping it would answer a broader question than was asked. */
export const misplacedFilter = (params: Params) =>
	Option.map(
		Arr.findFirst(
			Rec.toEntries(FILTER_SOURCES),
			([name, sources]) =>
				isSet(params[name]) && !Arr.some(sources, (source) => source === params.source),
		),
		([name, sources]) => ({ name, sources: Arr.join(sources, ", ") }),
	)

/** How the handler resolved the request before building the spec. */
export interface ResolvedQuery {
	readonly metric: string
	/** The query-engine group-by token (`resource_attribute` on traces becomes `attribute`). */
	readonly groupBy: string
	readonly attributeScope: AttributeScope
	readonly spanNameContains?: boolean
	/** Count only error spans (`metric=error_count` on traces). */
	readonly errorsOnly?: boolean
	/** `attribute_filters`, each on the map it was resolved to. */
	readonly attributeFilters?: ReadonlyArray<ScopedAttributeFilter>
	/** `user_property_filters` and `group_property_filters` in the engine's shape. */
	readonly userPropertyFilters?: ReadonlyArray<EngineAttributeFilter>
	readonly groupPropertyFilters?: ReadonlyArray<EngineAttributeFilter>
}

const groupsByAttribute = (params: Params) =>
	params.group_by === "attribute" || params.group_by === "resource_attribute"

/**
 * The attribute predicate. Grouping by the key without a value adds no "exists"
 * filter (spans without it stay in the "all" group); a value always filters.
 */
const attributeFilterOf = (params: Params): EngineAttributeFilter | undefined =>
	params.attribute_key === undefined || (groupsByAttribute(params) && params.attribute_value === undefined)
		? undefined
		: {
				key: params.attribute_key,
				...(params.attribute_value === undefined
					? { mode: "exists" }
					: { value: params.attribute_value, mode: "equals" }),
			}

/** Every attribute predicate of the query: `attribute_key`'s own, then `attribute_filters`. */
const allAttributeFilters = (
	params: Params,
	resolved: ResolvedQuery,
): ReadonlyArray<ScopedAttributeFilter> => {
	const own = attributeFilterOf(params)
	return [
		...(own === undefined ? [] : [{ scope: resolved.attributeScope, filter: own }]),
		...(resolved.attributeFilters ?? []),
	]
}

/** `{ attributeFilters, resourceAttributeFilters }`, each present when a predicate reads that map. */
const scopedAttributeFilters = (params: Params, resolved: ResolvedQuery) => {
	const filters = allAttributeFilters(params, resolved)
	const on = (scope: AttributeScope) =>
		Arr.map(
			Arr.filter(filters, (entry) => entry.scope === scope),
			(entry) => entry.filter,
		)
	const span = on("span")
	const resource = on("resource")
	return {
		...(span.length > 0 ? { attributeFilters: span } : undefined),
		...(resource.length > 0 ? { resourceAttributeFilters: resource } : undefined),
	}
}

/** Product events have one attribute map: every predicate reads it, whatever scope it resolved to. */
const eventAttributeFilters = (params: Params, resolved: ResolvedQuery) => {
	const filters = Arr.map(allAttributeFilters(params, resolved), (entry) => entry.filter)
	return filters.length > 0 ? { attributeFilters: filters } : undefined
}

/** The session filters that were set, by parameter name. */
const sessionFiltersOf = (params: Params): Readonly<Record<string, string>> =>
	Rec.fromEntries(
		Arr.flatMap(SESSION_FILTER_PARAMS, (name) => {
			const value = params[name]
			return value === undefined || value === "" ? [] : [[name, value] as const]
		}),
	)

const environmentsOf = (params: Params) =>
	params.environments && params.environments.length > 0 ? { environments: params.environments } : undefined

/**
 * The query as plain data. It is decoded against `QuerySpec` afterwards, which checks every
 * token and brand, so this stays free of casts.
 */
export const buildRawSpec = (params: Params, resolved: ResolvedQuery): Record<string, unknown> => {
	const { metric, groupBy, attributeScope } = resolved
	const groupKey = groupsByAttribute(params) ? params.attribute_key : undefined
	const isBreakdown = params.kind === "breakdown"
	const queryFields = {
		kind: params.kind,
		source: params.source,
		metric,
		groupBy: isBreakdown ? groupBy : [groupBy],
		...(isBreakdown
			? { limit: params.limit }
			: (params.bucket_seconds ?? 0) > 0
				? { bucketSeconds: params.bucket_seconds }
				: undefined),
	}
	const withFilters = (filters: Record<string, unknown>) =>
		Rec.keys(filters).length > 0 ? { ...queryFields, filters } : queryFields

	switch (params.source) {
		case "traces":
			return withFilters({
				...(params.service && { serviceName: params.service }),
				...(params.span_name && { spanName: params.span_name }),
				...(params.span_name &&
					resolved.spanNameContains && { matchModes: { spanName: "contains" } }),
				...(params.root_spans_only && { rootSpansOnly: true }),
				...(resolved.errorsOnly === true && { errorsOnly: true }),
				...environmentsOf(params),
				...(params.commit_shas &&
					params.commit_shas.length > 0 && { commitShas: params.commit_shas }),
				...Option.match(Option.fromUndefinedOr(groupKey), {
					onNone: () => undefined,
					onSome: (groupKey) =>
						attributeScope === "resource"
							? { groupByResourceAttributeKey: groupKey }
							: { groupByAttributeKeys: [groupKey] },
				}),
				...scopedAttributeFilters(params, resolved),
				...((params.apdex_threshold_ms ?? 0) > 0 && { apdexThresholdMs: params.apdex_threshold_ms }),
			})
		case "logs":
			return withFilters({
				...(params.service && { serviceName: params.service }),
				...(params.severity && { severity: params.severity }),
				...Option.match(Option.fromUndefinedOr(groupKey), {
					onNone: () => undefined,
					onSome: (groupKey) =>
						attributeScope === "resource"
							? { groupByResourceAttributeKey: groupKey }
							: { groupByAttributeKey: groupKey },
				}),
				...environmentsOf(params),
				...scopedAttributeFilters(params, resolved),
			})
		case "product_events":
			return withFilters({
				...Rec.fromEntries(
					Arr.flatMap(SESSION_FILTER_PARAMS, (name) => {
						const value = params[name]
						return value === undefined || value === ""
							? []
							: [[SESSION_FILTERS[name], value] as const]
					}),
				),
				...(isNumericMetric(metric) &&
					params.value_attribute !== undefined && { valueAttributeKey: params.value_attribute }),
				...(params.event_name && params.event_name.length > 0 && { eventNames: params.event_name }),
				...(params.event_kind && params.event_kind.length > 0 && { kinds: params.event_kind }),
				...(params.host && { hosts: [params.host] }),
				...(params.page_path && { pagePaths: [params.page_path] }),
				...(params.service && { serviceNames: [params.service] }),
				...Option.match(Option.fromUndefinedOr(groupKey), {
					onNone: () => undefined,
					onSome: (groupKey) => ({ groupByAttributeKey: groupKey }),
				}),
				...eventAttributeFilters(params, resolved),
				...(params.group_by === "user_property" && { groupByUserPropertyKey: params.property_key }),
				...(params.group_by === "group_property" && { groupByGroupPropertyKey: params.property_key }),
				...((resolved.userPropertyFilters ?? []).length > 0 && {
					userPropertyFilters: resolved.userPropertyFilters,
				}),
				...((resolved.groupPropertyFilters ?? []).length > 0 && {
					groupPropertyFilters: resolved.groupPropertyFilters,
				}),
			})
		case "metrics":
			return {
				...queryFields,
				...Option.match(Option.fromUndefinedOr(params.space_aggregation), {
					onNone: () => undefined,
					onSome: (space_aggregation) => ({ spaceAggregation: space_aggregation }),
				}),
				filters: {
					metricName: params.metric_name,
					metricType: params.metric_type,
					...(params.service && { serviceName: params.service }),
					...environmentsOf(params),
					...Option.match(Option.fromUndefinedOr(groupKey), {
						onNone: () => undefined,
						onSome: (groupKey) =>
							attributeScope === "resource"
								? { groupByResourceAttributeKey: groupKey }
								: { groupByAttributeKey: groupKey },
					}),
					...scopedAttributeFilters(params, resolved),
				},
			}
	}
}

const isMetricsMetric = Schema.is(MetricsMetric)

/** A histogram merges its series' buckets; only sum and gauge series are combined one by one. */
const isHistogramType = (metricType: Params["metric_type"]): boolean =>
	metricType === "histogram" || metricType === "exponential_histogram"

// Counter names that arrive as gauges from Prometheus-style exporters.
const COUNTER_NAME = /(_total|_count|_sum|_bucket)$/

/** Caveats on numbers that are easy to misread, rendered above the result. */
const metricsWarningsFor = (params: Params, metric: string): Array<string> => {
	if (params.source === "product_events") {
		const sessionKeyed =
			Rec.keys(sessionFiltersOf(params)).length > 0 ||
			Arr.contains(Rec.keys(SESSION_FILTERS), params.group_by ?? "")
		return sessionKeyed
			? [
					"Session dimensions come from the event's browser or app session. Server-side events have no session: a session filter leaves them out, and a session group_by puts them under (none).",
				]
			: []
	}
	if (params.source !== "metrics") return []
	const warnings: Array<string> = []
	const looksLikeCounter =
		params.metric_type === "sum" ||
		(params.metric_type === "gauge" && COUNTER_NAME.test(params.metric_name ?? ""))
	if (metric === "sum" && looksLikeCounter) {
		warnings.push(
			"metric=sum adds raw samples. On a cumulative counter (most OTel and Prometheus counters) that " +
				"totals running counts and is not a real figure; use metric=increase for the total over the " +
				"window or metric=rate for per-second throughput. sum is right only for delta-temporality counters.",
		)
	}
	if (params.space_aggregation !== undefined && isHistogramType(params.metric_type)) {
		warnings.push(
			"space_aggregation does not apply to a histogram: its series' buckets are merged first, and " +
				"`metric` is read from the merged distribution.",
		)
	}
	const additive =
		(metric === "sum" || metric === "rate" || metric === "increase") &&
		(params.space_aggregation ?? "sum") === "sum"
	const splitsByEnv =
		(params.environments !== undefined && params.environments.length > 0) ||
		params.group_by === "resource_attribute"
	if (additive && !splitsByEnv) {
		warnings.push(
			"No environments filter: series from every deployment environment are added together. Pass " +
				"environments, or group_by=resource_attribute attribute_key=deployment.environment to split them.",
		)
	}
	return warnings
}

const queryContextOf = (params: Params, resolved: ResolvedQuery): Output["queryContext"] => {
	const attributeFilters = Arr.map(allAttributeFilters(params, resolved), (entry) => entry.filter)
	return {
		source: params.source,
		...(params.service && { serviceName: params.service }),
		...(params.span_name && { spanName: params.span_name }),
		...(params.root_spans_only && { rootSpansOnly: true }),
		...(resolved.errorsOnly === true && { errorsOnly: true }),
		...(params.environments && params.environments.length > 0 && { environments: params.environments }),
		...(params.commit_shas && params.commit_shas.length > 0 && { commitShas: params.commit_shas }),
		...(params.severity && { severity: params.severity }),
		...(params.event_name &&
			params.event_name.length > 0 && { eventName: Arr.join(params.event_name, ",") }),
		...(params.event_kind &&
			params.event_kind.length > 0 && { eventKind: Arr.join(params.event_kind, ",") }),
		...(params.host && { host: params.host }),
		...(params.page_path && { pagePath: params.page_path }),
		...(params.source === "product_events" &&
			Rec.keys(sessionFiltersOf(params)).length > 0 && { sessionFilters: sessionFiltersOf(params) }),
		...(params.source === "product_events" &&
			isNumericMetric(resolved.metric) &&
			params.value_attribute !== undefined && { valueAttribute: params.value_attribute }),
		...(params.metric_name && { metricName: params.metric_name }),
		...(params.metric_type && { metricType: params.metric_type }),
		...(params.apdex_threshold_ms !== undefined &&
			params.apdex_threshold_ms > 0 && { apdexThresholdMs: params.apdex_threshold_ms }),
		...(params.bucket_seconds !== undefined &&
			params.bucket_seconds > 0 && { bucketSeconds: params.bucket_seconds }),
		...(params.kind === "breakdown" && params.limit !== undefined && { limit: params.limit }),
		...(attributeFilters.length > 0 && { attributeFilters }),
	}
}

/** The one environment a chart covers, for a tool that takes a single one. */
const onlyEnvironment = ({ environments = [] }: Output["queryContext"]): string | undefined =>
	environments.length === 1 ? environments[0] : undefined

/**
 * The bucket view of a charted histogram. That tool takes one environment and one datapoint label,
 * so a chart on several environments or with attribute filters is said to be narrower than the call.
 */
const distributionCall = (
	ctx: Output["queryContext"],
	window: { readonly start_time: string; readonly end_time: string },
): NextCall => {
	const environments = ctx.environments ?? []
	const sameScope = environments.length <= 1 && (ctx.attributeFilters ?? []).length === 0
	return doc.next(
		"get_metric_distribution",
		{
			...window,
			metric_name: ctx.metricName,
			metric_type: ctx.metricType,
			service: ctx.serviceName,
			environment: onlyEnvironment(ctx),
		},
		sameScope
			? "see where the observations sit, bucket by bucket"
			: "see where the observations sit, bucket by bucket (broader than this chart: that tool takes one environment and one datapoint label, so it does not carry all of this chart's filters)",
	)
}

/** The first group of a breakdown by `groupBy`: the one a follow-up call opens. */
const topOf = (output: Output, groupBy: string): string | undefined =>
	output.result.kind === "breakdown" && output.groupBy === groupBy ? output.result.data[0]?.name : undefined

const nextCallsFor = (output: Output): ReadonlyArray<NextCall> => {
	const ctx = output.queryContext
	const window = { start_time: output.timeRange.start, end_time: output.timeRange.end }
	switch (ctx.source) {
		case "traces": {
			const service = topOf(output, "service") ?? ctx.serviceName
			const spanName = topOf(output, "span_name") ?? ctx.spanName
			const isErrors = ctx.errorsOnly === true || output.metric === "error_rate"
			return [
				doc.next(
					"search_traces",
					{
						...window,
						service,
						span_name: spanName,
						...traceEnvironmentArgs(ctx.environments),
						attribute_filters: filterListArg(ctx.attributeFilters),
						root_only: ctx.rootSpansOnly === true ? true : undefined,
						// The chart measured errors, on child spans too unless it read root spans only.
						has_error: isErrors ? true : undefined,
						span_level: isErrors && ctx.rootSpansOnly !== true ? true : undefined,
					},
					`${
						output.result.kind === "breakdown"
							? "find specific traces behind a breakdown entry"
							: "find traces to drill into"
					}${ctx.commitShas === undefined ? "" : " (every commit: that tool takes no commit_shas)"}`,
				),
			]
		}
		case "logs":
			return [
				doc.next(
					"search_logs",
					{
						...window,
						service: topOf(output, "service") ?? ctx.serviceName,
						environment: onlyEnvironment(ctx),
						severity: ctx.severity,
						attribute_filters: filterListArg(ctx.attributeFilters),
					},
					(ctx.environments ?? []).length > 1
						? "see individual log entries (every environment: that tool takes one)"
						: "see individual log entries",
				),
			]
		case "metrics":
			return [
				doc.next(
					"explore_attributes",
					{ ...window, source: "metrics", metric_name: ctx.metricName, service: ctx.serviceName },
					"discover this metric's attribute keys for filtering or grouping",
				),
				// One aggregate hides the shape: a histogram's buckets show where the observations sit.
				...(ctx.metricType === "histogram" || ctx.metricType === "exponential_histogram"
					? [distributionCall(ctx, window)]
					: []),
			]
		case "product_events":
			return [doc.next("list_product_events", {}, "discover event names to filter by")]
	}
}

const isWeightedCount = (output: Output) =>
	output.queryContext.source === "traces" && output.metric === "count"

/** Trace counts are sample-weighted; latencies are not (tail sampling skews them). */
const samplingNote = (output: Output): string | undefined => {
	if (output.queryContext.source !== "traces") return undefined
	if (output.metric === "count")
		return "count is an estimate of spans that happened, weighted by each span's sample rate and rounded; it is not the number of stored spans."
	if (Str.includes("duration")(output.metric))
		return "Durations are computed over the stored spans without sample-rate weighting; under tail sampling they lean toward the kept (slow or failed) spans."
	return undefined
}

const MODE_OPERATORS: ReadonlyMap<string, string> = new Map([
	["equals", "="],
	["contains", "contains"],
	["gt", ">"],
	["gte", ">="],
	["lt", "<"],
	["lte", "<="],
])

/** `http.route = /checkout`, `http.response.status_code >= 500`, `NOT user.id exists`. */
const attributeConditionText = (
	filter: NonNullable<Output["queryContext"]["attributeFilters"]>[number],
): string => {
	const body =
		filter.mode === "exists"
			? `${filter.key} exists`
			: filter.mode === "in"
				? `${filter.key} in (${Arr.join(filter.values ?? [], ", ")})`
				: `${filter.key} ${MODE_OPERATORS.get(filter.mode) ?? filter.mode} ${filter.value ?? ""}`
	return filter.negated === true ? `NOT ${body}` : body
}

const UNIT_WORDS = {
	duration_s: "seconds",
	duration_ms: "milliseconds",
	duration_us: "microseconds",
	duration_ns: "nanoseconds",
	bytes: "bytes",
	percent: "ratio (0 to 1)",
	percent_100: "percent (0 to 100)",
	requests_per_sec: "per second",
	number: undefined,
} as const satisfies Record<QueryDataUnit, string | undefined>

// Time per second is a ratio (CPU seconds become cores), not a duration: `unit` is `number`.
const TIME_RATE_WORDS: Rec.ReadonlyRecord<string, string> = {
	duration_s: "ratio (seconds per second)",
	duration_ms: "milliseconds per second (1,000 is a ratio of 1)",
	duration_us: "microseconds per second (1,000,000 is a ratio of 1)",
	duration_ns: "nanoseconds per second (1,000,000,000 is a ratio of 1)",
}

/** A metric's declared unit as one call read it; `unread` when the read failed. */
interface DeclaredUnitRead extends MetricDeclaredUnit {
	readonly unread: boolean
}

/** No declared unit, read or not asked for. */
const NO_DECLARED_UNIT: DeclaredUnitRead = { unit: "", alsoDeclared: [], unread: false }

/** What a metric's values are in: metric values print as bare numbers, so the unit is named once. */
const metricUnitText = (output: Output): string | undefined => {
	const ctx = output.queryContext
	const countsThings = output.metric === "count" || ctx.spaceAggregation === "count"
	if (ctx.source !== "metrics" || countsThings) return undefined
	const declared = ctx.metricUnit
	const valueUnit = metricValueUnit(ctx.metricName, declared)
	const word = UNIT_WORDS[valueUnit]
	const isRate = output.metric === "rate"
	const perSecond = isRate ? " per second" : ""
	// Another service, or this one earlier in the window, declared another unit: nothing converts them.
	const others = ctx.metricUnitsAlsoDeclared ?? []
	const mixed =
		others.length === 0
			? ""
			: ` (also declared for this metric in range: ${Arr.join(
					Arr.map(others, (unit) => untrustedName(unit, 40)),
					", ",
				)}; values may mix units${ctx.serviceName === undefined ? ", pass service to narrow it" : ""})`
	// The catalog has no environment column: the unit may be one another environment declares.
	const acrossEnvironments =
		ctx.metricUnitAcrossEnvironments !== true
			? ""
			: ctx.serviceName === undefined
				? " (declared somewhere in the org: the catalog cannot tell environments apart; pass service to narrow it)"
				: " (declared by this service in some environment: the catalog cannot tell environments apart)"
	const unread = declared === undefined && ctx.metricUnitUnread === true
	if (word !== undefined) {
		const guessed =
			declared !== undefined
				? ""
				: unread
					? " (guessed from the metric name; its declared unit could not be read)"
					: " (guessed from the metric name; it declares no unit)"
		const measured = Option.getOrElse(
			Option.filter(Rec.get(TIME_RATE_WORDS, valueUnit), () => isRate),
			() => `${word}${perSecond}`,
		)
		return `${measured}${guessed}${mixed}${acrossEnvironments}`
	}
	if (declared === undefined || declared === "1") {
		// A bare number needs no unit line, unless its unit is unknown or another service's differs.
		const bare = isRate ? UNIT_WORDS.requests_per_sec : undefined
		const note = `${unread ? " (its declared unit could not be read)" : ""}${mixed}${acrossEnvironments}`
		return note === "" ? bare : `${bare ?? (unread ? "unknown" : "no unit")}${note}`
	}
	// A unit with no word here (`KiBy`, `{message}`) is shown as the metric sent it.
	return `${untrustedName(declared, 40)}${perSecond}${mixed}${acrossEnvironments}`
}

export const renderQueryData = (output: Output): ToolDoc => {
	const capitalize = (s: string) => `${Str.toUpperCase(s.charAt(0))}${Str.slice(1)(s)}`
	const valueAttribute = output.queryContext.valueAttribute
	const measured = valueAttribute === undefined ? output.metric : `${output.metric}(${valueAttribute})`
	const title = `${capitalize(output.queryContext.source)} ${capitalize(output.kind)}: ${measured}`
	// Metric counts are not sample-weighted, so an averaged one keeps its fraction.
	const shown = (value: number) =>
		formatMetricValue(output.metric, value, {
			fractionalCounts: output.queryContext.source === "metrics",
		})
	const conditions = Arr.map(output.queryContext.attributeFilters ?? [], attributeConditionText)
	const sessions = Arr.map(
		Rec.toEntries(output.queryContext.sessionFilters ?? {}),
		([name, value]) => `${name} = ${value}`,
	)
	const scope: ToolDoc["scope"] = [
		["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
		["Grouped by", output.groupBy],
		["Unit", metricUnitText(output)],
		["Across series", output.queryContext.spaceAggregation],
		...(conditions.length > 0 ? [["Attributes", Arr.join(conditions, " AND ")] as const] : []),
		...(sessions.length > 0 ? [["Sessions", Arr.join(sessions, " AND ")] as const] : []),
	]
	const decisions =
		output.decisions !== undefined && output.decisions.length > 0
			? [doc.heading("Defaults applied"), doc.list(output.decisions)]
			: []
	const next = nextCallsFor(output)
	if (output.warnings !== undefined && output.warnings.length > 0) {
		decisions.unshift(doc.heading("Warnings"), doc.list(output.warnings))
	}
	const hints = output.emptyHints ?? []
	const notes = [
		...(samplingNote(output) === undefined ? [] : [doc.text(samplingNote(output) ?? "")]),
		...(hints.length > 0 ? [doc.heading("Why this may be empty"), doc.list(hints)] : []),
	]
	const emptyWith = (message: string) => ({ message, ...(hints.length > 0 ? { hints } : undefined) })

	if (output.result.kind === "timeseries") {
		const points = output.result.data
		if (points.length === 0) {
			return { title, scope, empty: emptyWith("No data points found."), blocks: decisions, next }
		}
		const seriesKeys = [...new Set(Arr.flatMap(points, (point) => Rec.keys(point.series)))]
		if (seriesKeys.length === 0) seriesKeys.push("value")
		const { labels, lastIsPartial } = bucketLabels(
			Arr.map(points, (point) => point.bucket),
			output.timeRange.end,
			output.queryContext.bucketSeconds,
		)
		// A bucket with no rows has no value: printing 0 there reads as a measured all-clear.
		const cell = (value: number | undefined) => (value === undefined ? "-" : shown(value))
		const hasGaps = Arr.some(points, (point) =>
			Arr.some(seriesKeys, (key) => point.series[key] === undefined),
		)
		return {
			title,
			scope,
			blocks: [
				...decisions,
				doc.text(`Data points: ${formatNumber(points.length)}`),
				doc.table(
					["Bucket", ...Arr.map(seriesKeys, (key) => untrustedName(key, 120))],
					Arr.map(points, (point, i) => [
						labels[i] ?? point.bucket,
						...Arr.map(seriesKeys, (key) => cell(point.series[key])),
					]),
				),
				...(hasGaps ? [doc.text("`-`: no rows in that bucket (no data, not a measured 0).")] : []),
				...(output.total === undefined
					? []
					: [
							doc.text(
								`**Whole window: ${shown(output.total)} ${measured}.** ${
									DISTINCT_METRICS.has(output.metric)
										? "A distinct count over the window, not the sum of the buckets: the same one can be in several."
										: "Over every event in the window."
								}`,
							),
						]),
				...(lastIsPartial ? [doc.text(PARTIAL_BUCKET_NOTE)] : []),
				...notes,
			],
			next,
		}
	}

	const items = output.result.data
	if (items.length === 0) {
		return { title, scope, empty: emptyWith("No data found."), blocks: decisions, next }
	}
	return {
		title,
		scope,
		blocks: [
			...decisions,
			doc.table(
				["Name", isWeightedCount(output) ? "count (estimated)" : measured],
				Arr.map(items, (item) => [untrustedName(item.name, 200), shown(item.value)]),
			),
			...notes,
		],
		// The limit was reached, so groups past it may exist: the list does not claim to be whole.
		...(items.length >= (output.queryContext.limit ?? Number.POSITIVE_INFINITY)
			? {
					truncation: {
						shown: items.length,
						noun: `groups, the \`limit\`${items.length < MAX_BREAKDOWN_LIMIT ? `; raise it (up to ${MAX_BREAKDOWN_LIMIT}) for more` : ""}`,
					},
				}
			: undefined),
		next,
	}
}

export function registerQueryDataTool(server: McpToolRegistrar) {
	server.define({
		name: "query_data",
		title: "Query Data",
		description: queryDataDescription,
		parameters: queryDataSchema,
		aliases: P.SERVICE_ALIASES,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Querying telemetry", "Running a query", "Pulling the numbers"],
		handler: Effect.fn("McpTool.queryData")(function* (input) {
			// Spellings agents used for tokens the engine names differently (commit_sha, a dotted
			// attribute key as group_by, error_count) are rewritten before anything validates them.
			const aliases = resolveTokenAliases(input)
			const params: Params = {
				...input,
				metric: aliases.metric,
				group_by: aliases.group_by,
				attribute_key: aliases.attribute_key,
			}
			const windowOf = params.source === "product_events" ? EVENTS_WINDOW : WINDOW
			const resolvedWindow = yield* windowOf.resolve(params, "query_data")
			const et = resolvedWindow.et
			// Moved forward here and by `execute` when the window is past a breakdown limit.
			let st = resolvedWindow.st
			const breakdownRangeSeconds = maxBreakdownRangeSeconds(params.source)
			const breakdownStartMs = Num.subtract(
				parseWarehouseDateTime(et),
				Num.multiply(breakdownRangeSeconds, 1000),
			)
			const clampedBreakdown =
				params.kind === "breakdown" && parseWarehouseDateTime(st) < breakdownStartMs
			if (clampedBreakdown) st = warehouseDateTime(breakdownStartMs)

			if (params.attribute_value !== undefined && params.attribute_key === undefined) {
				return yield* new McpInvalidInputError({
					message:
						"`attribute_value` requires `attribute_key`. Use explore_attributes to discover available keys.",
					parameter: "attribute_key",
					example: 'attribute_key="http.method" attribute_value="GET"',
				})
			}

			if (groupsByAttribute(params) && params.attribute_key === undefined) {
				return yield* new McpInvalidInputError({
					message: `\`group_by=${params.group_by}\` requires \`attribute_key\`. Use explore_attributes to discover available keys.`,
					parameter: "attribute_key",
					example:
						params.group_by === "attribute"
							? 'group_by="attribute" attribute_key="http.method"'
							: 'group_by="resource_attribute" attribute_key="k8s.pod.name"',
				})
			}

			if (
				(params.group_by === "user_property" || params.group_by === "group_property") &&
				params.property_key === undefined
			) {
				return yield* new McpInvalidInputError({
					message: `\`group_by=${params.group_by}\` requires \`property_key\`. Use explore_attributes source=${params.group_by === "user_property" ? "user_properties" : "group_properties"} to discover keys.`,
					parameter: "property_key",
					example: `source="product_events" group_by="${params.group_by}" property_key="plan"`,
				})
			}

			const eventsOnly = Arr.findFirst(
				[
					"value_attribute",
					"user_property_filters",
					"group_property_filters",
					"property_key",
					...SESSION_FILTER_PARAMS,
				] as const,
				(name) => params.source !== "product_events" && params[name] !== undefined,
			)
			if (Option.isSome(eventsOnly)) {
				return yield* new McpInvalidInputError({
					message: `\`${eventsOnly.value}\` applies to source=product_events only; source=${params.source} has no sessions or event properties. For spans, filter with attribute_key or attribute_filters.`,
					parameter: eventsOnly.value,
				})
			}
			const misplaced = misplacedFilter(params)
			if (Option.isSome(misplaced)) {
				const { name, sources } = misplaced.value
				return yield* new McpInvalidInputError({
					message: `\`${name}\` does not filter source=${params.source} (it applies to ${sources}). Drop it, or filter with attribute_key or attribute_filters.`,
					parameter: name,
				})
			}
			if (params.space_aggregation !== undefined && params.source !== "metrics") {
				return yield* new McpInvalidInputError({
					message: `\`space_aggregation\` applies to source=metrics only: it combines a metric's series. source=${params.source} has one value per group.`,
					parameter: "space_aggregation",
				})
			}
			if (params.source === "product_events") {
				const numeric = isNumericMetric(params.metric)
				if (numeric && params.value_attribute === undefined) {
					return yield* new McpInvalidInputError({
						message: `metric=${params.metric} aggregates a numeric property: name it with \`value_attribute\`. Use explore_attributes source=product_events to see an event's properties.`,
						parameter: "value_attribute",
						example: `source="product_events" metric="${params.metric}" value_attribute="amount" event_name=["plan_started"]`,
					})
				}
				if (!numeric && params.metric !== undefined && params.value_attribute !== undefined) {
					return yield* new McpInvalidInputError({
						message: `\`value_attribute\` is read by sum, avg, min, max, p50, p95 and p99; metric=${params.metric} counts events or identities. Drop one of them.`,
						parameter: "metric",
						example: 'source="product_events" metric="sum" value_attribute="amount"',
					})
				}
			}

			if (
				params.source === "metrics" &&
				(params.metric_name === undefined || params.metric_type === undefined)
			) {
				return yield* new McpInvalidInputError({
					message:
						"`source=metrics` requires `metric_name` and `metric_type`. Use list_metrics to discover available metrics.",
					parameter: params.metric_name === undefined ? "metric_name" : "metric_type",
					example:
						'source="metrics" metric_name="http.server.duration" metric_type="histogram" metric="avg"',
				})
			}

			// Reject an out-of-vocabulary metric/group_by HERE, while we still know which source and
			// kind were asked for. Downstream, `QuerySpec` rejects the same value as an opaque
			// SchemaError that names neither the combination nor the alternatives.
			// Traces have no resource_attribute token: it is group_by=attribute on the resource map.
			const requestedGroupBy =
				params.source === "traces" && params.group_by === "resource_attribute"
					? "attribute"
					: params.group_by
			const badToken = describeInvalidQuerySpec({
				source: params.source,
				kind: params.kind,
				metric: params.metric,
				groupBy: requestedGroupBy,
			})
			if (badToken !== undefined) {
				const percentileNote =
					params.source === "metrics" && /^p\d+/.test(params.metric ?? "")
						? " Metric percentiles are p50, p75, p90, p95 and p99; for request latency use source=traces metric=p95_duration."
						: ""
				return yield* new McpInvalidInputError({
					message: `${badToken.message}${percentileNote}`,
					parameter:
						params.metric !== undefined &&
						!tokensFor(params.source, params.kind).metrics.includes(params.metric)
							? "metric"
							: "group_by",
					example: badToken.example,
				})
			}

			const isHistogram = isHistogramType(params.metric_type)
			if (
				params.source === "metrics" &&
				isHistogram &&
				(params.metric === "rate" || params.metric === "increase")
			) {
				return yield* new McpInvalidInputError({
					message: `metric=${params.metric} needs a counter (metric_type sum or gauge). For a histogram use count (observations per bucket) or avg.`,
					parameter: "metric",
					example: `source="metrics" metric_name="${params.metric_name ?? "http.server.duration"}" metric_type="histogram" metric="count"`,
				})
			}
			if (params.source === "metrics" && isHistogram && params.metric === "latest") {
				return yield* new McpInvalidInputError({
					message:
						"metric=latest reads a series' last value, which a histogram does not have. Use avg, a percentile (p50 to p99), or count.",
					parameter: "metric",
					example: `source="metrics" metric_name="${params.metric_name ?? "http.server.duration"}" metric_type="histogram" metric="p95"`,
				})
			}

			const [sourceDefaultMetric, availableMetrics] = DEFAULT_METRIC[params.source]
			// A property to measure and no way named: adding it up is what was asked for.
			const defaultMetric =
				params.source === "product_events" && params.value_attribute !== undefined
					? "sum"
					: sourceDefaultMetric
			const [defaultGroupBy, availableGroupBys] = DEFAULT_GROUP_BY[params.source][params.kind]
			const metric = params.metric ?? defaultMetric

			const decisions: Array<string> = [...aliases.decisions]
			if (clampedBreakdown)
				decisions.push(
					`start_time: moved to ${st}; a breakdown covers at most ${Num.divideUnsafe(breakdownRangeSeconds, 86_400)} days. Use kind="timeseries" for a longer trend.`,
				)
			if (params.start_time === undefined)
				decisions.push(
					params.source === "product_events"
						? `start_time: defaulted to 7 days before end_time (${st})`
						: `start_time: defaulted to ${windowOf.spec.defaultHours} hours before end_time (${st})`,
				)

			if (params.end_time === undefined) decisions.push(`end_time: defaulted to now (${et})`)
			// Defaults that cannot change the answer (logs' only metric, no grouping) are not noted.
			if (params.metric === undefined && params.source !== "logs") {
				decisions.push(`metric: defaulted to "${defaultMetric}" (available: ${availableMetrics})`)
			}
			if (params.group_by === undefined && defaultGroupBy !== "none") {
				decisions.push(`group_by: defaulted to "${defaultGroupBy}" (available: ${availableGroupBys})`)
			}
			const spaceAggregation =
				params.source !== "metrics" || isHistogram
					? undefined
					: (params.space_aggregation ??
						(isMetricsMetric(metric) ? defaultSpaceAggregation(metric) : undefined))
			if (spaceAggregation !== undefined && params.space_aggregation === undefined) {
				decisions.push(
					`space_aggregation: defaulted to "${spaceAggregation}", how the series of a group combine (available: ${Arr.join(MetricsSpaceAggregation.literals, ", ")})`,
				)
			}

			const { userPropertyFilters, groupPropertyFilters } = yield* propertyFiltersOf(params)

			const requestedFilters = engineAttributeFilters(params.attribute_filters ?? [])
			if (Result.isFailure(requestedFilters)) {
				return yield* new McpInvalidInputError({
					message: requestedFilters.failure,
					parameter: "attribute_filters",
					example: 'attribute_filters=[{"key":"http.route","value":"/checkout"}]',
				})
			}
			const resourceOnEvents = Arr.findFirst(
				requestedFilters.success,
				(entry) => params.source === "product_events" && entry.scope === "resource",
			)
			if (Option.isSome(resourceOnEvents)) {
				return yield* new McpInvalidInputError({
					message: `attribute_filters "${resourceOnEvents.value.filter.key}": product events have no resource attributes. Drop \`scope\`.`,
					parameter: "attribute_filters",
				})
			}

			// One read of the window's keys answers attribute_key and every filter without a scope.
			const window = { startTime: st, endTime: et }
			const known = yield* Effect.cached(knownAttributeKeys(params, window))
			const attributeScope = yield* resolveAttributeScope(params, window, known)
			if (attributeScope.decision !== undefined) decisions.push(attributeScope.decision)
			const scope = attributeScope.scope
			const needsLookup =
				params.source !== "product_events" &&
				Arr.some(requestedFilters.success, (entry) => entry.scope === undefined)
			const keys = needsLookup ? yield* known : undefined
			const attributeFilters = Arr.map(requestedFilters.success, (entry): ScopedAttributeFilter => ({
				scope:
					entry.scope ??
					(keys === undefined
						? "span"
						: pickAttributeScope(entry.filter.key, keys.primary, keys.resource)),
				filter: entry.filter,
			}))
			const onResource = Arr.filter(
				attributeFilters,
				(entry, index) =>
					entry.scope === "resource" && requestedFilters.success[index]?.scope === undefined,
			)
			if (onResource.length > 0) {
				decisions.push(
					`attribute_filters: ${Arr.join(
						Arr.map(onResource, (entry) => `"${entry.filter.key}"`),
						", ",
					)} matched on resource attributes (\`scope\` overrides)`,
				)
			}
			const baseGroupBy = requestedGroupBy ?? defaultGroupBy
			const groupBy =
				(params.source === "metrics" || params.source === "logs") &&
				baseGroupBy === "attribute" &&
				scope === "resource"
					? "resource_attribute"
					: baseGroupBy

			const tenant = yield* CurrentMcpTenant
			const queryEngine = yield* QueryEngineService
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.source": params.source,
				"maple.ai.kind": params.kind,
			})

			let total: number | undefined
			const run = Effect.fn("McpQueryData.run")(function* (resolved: ResolvedQuery) {
				const rawSpec = buildRawSpec(params, resolved)
				const query = yield* decodeQuerySpec(rawSpec).pipe(
					Effect.mapError(
						(error) =>
							new McpInvalidInputError({
								message: describeQuerySpecDecodeError(rawSpec, error.message),
							}),
					),
				)
				// Moves start_time forward when the window is past a breakdown limit (the range cap is
				// applied above, so in practice the span budget), at most twice, only ever narrower.
				const execute = (narrowings: number): ReturnType<typeof queryEngine.execute> =>
					queryEngine
						.execute(tenant, new QueryEngineExecuteRequest({ startTime: st, endTime: et, query }))
						.pipe(
							Effect.catchTag("@maple/http/errors/QueryEngineValidationError", (error) => {
								const fitting = error.fittingRangeSeconds
								const narrowedMs = Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(fitting), (fitting) =>
										Num.subtract(parseWarehouseDateTime(et), Num.multiply(fitting, 1000)),
									),
								)
								if (
									narrowedMs === undefined ||
									narrowedMs <= parseWarehouseDateTime(st) ||
									narrowings >= 2
								)
									return Effect.fail(error)
								st = warehouseDateTime(narrowedMs)
								decisions.push(
									`start_time: moved to ${st}, the widest window this breakdown runs on (${error.details[0] ?? error.message}). Query the earlier part with its own end_time.`,
								)
								return execute(Num.increment(narrowings))
							}),
						)
				const response = yield* execute(0).pipe(
					Effect.catchTags({
						"@maple/http/errors/QueryEngineValidationError": (error) =>
							Effect.fail(
								new McpInvalidInputError({
									message:
										error.details.length > 0
											? `${error.message}\n${Arr.join(error.details, "\n")}`
											: error.message,
								}),
							),
						"@maple/http/errors/QueryEngineTimeoutError": () =>
							Effect.fail(
								new McpQueryBudgetError({
									message:
										"The query ran past its time limit. Narrow start_time/end_time, add filters, or use a coarser bucket_seconds.",
									pipeName: "query_data",
									setting: "max_execution_time",
								}),
							),
						// Shared exact warehouse table; the mapping appends the schema-apply hint for drift.
						...warehouseReadToMcpHandlers("query_data"),
					}),
				)
				const result = response.result
				const mapped: Output["result"] | undefined =
					result.kind === "timeseries"
						? {
								kind: "timeseries",
								data: Arr.map(result.data, (point) => ({
									bucket: point.bucket,
									series: { ...point.series },
								})),
							}
						: result.kind === "breakdown"
							? {
									kind: "breakdown",
									data: Arr.map(result.data, (item) => ({
										// The group of events with no value (no session, no such prop) is
										// named as the timeseries names it, not left blank.
										name:
											params.source === "product_events" && item.name === ""
												? "(none)"
												: item.name,
										value: item.value,
									})),
								}
							: undefined
				if (mapped === undefined) {
					return yield* new McpQueryError({
						message: `The query engine returned a "${result.kind}" result for a ${params.kind} query.`,
						pipeName: "query_data",
					})
				}
				// A product question is usually "how many in this period": one number the buckets cannot
				// give for a distinct count. One more read, only for an ungrouped event series.
				if (query.source === "product_events" && query.kind === "timeseries" && groupBy === "none") {
					total = yield* withTenantExecutor(
						productEventsTotal({
							startTime: st,
							endTime: et,
							metric: query.metric,
							...Option.match(Option.fromUndefinedOr(query.filters), {
								onNone: () => undefined,
								onSome: (filters) => ({ filters }),
							}),
						}),
					).pipe(orFallback("product events window total", () => undefined))
				}
				return mapped
			})

			const resolvedQuery: ResolvedQuery = {
				metric,
				groupBy,
				attributeScope: scope,
				errorsOnly: aliases.errorsOnly,
				...(attributeFilters.length > 0 ? { attributeFilters } : undefined),
				...Option.match(Option.fromUndefinedOr(userPropertyFilters), {
					onNone: () => undefined,
					onSome: (userPropertyFilters) => ({ userPropertyFilters }),
				}),
				...Option.match(Option.fromUndefinedOr(groupPropertyFilters), {
					onNone: () => undefined,
					onSome: (groupPropertyFilters) => ({ groupPropertyFilters }),
				}),
			}
			// The unit the metric declares, read beside the query: its name is only a guess. A read
			// that failed is kept apart from a metric that declares none.
			const declaredUnitOf =
				params.source === "metrics" &&
				params.metric_name !== undefined &&
				params.metric_type !== undefined
					? withTenantExecutor(
							metricDeclaredUnit({
								metricName: params.metric_name,
								metricType: params.metric_type,
								...Option.match(Option.fromUndefinedOr(params.service), {
									onNone: () => undefined,
									onSome: (service) => ({ service }),
								}),
								timeRange: { startTime: st, endTime: et },
							}),
						).pipe(
							Effect.map((found) => ({ ...found, unread: false })),
							orFallback("metric declared unit", () => ({ ...NO_DECLARED_UNIT, unread: true })),
						)
					: Effect.succeed(NO_DECLARED_UNIT)
			const [firstRead, declared] = yield* Effect.all([run(resolvedQuery), declaredUnitOf], {
				concurrency: 2,
			})
			const declaredUnit = declared.unit
			let resolved = firstRead
			// Exact span names are easy to miss (`resetAudienceAssignments` vs the real
			// `CampaignsV2Handler.resetAudienceAssignments`): retry as a substring, like search_traces.
			// Not with errorsOnly: an empty count of errors is an answer, not a missed name.
			if (
				params.source === "traces" &&
				params.span_name !== undefined &&
				!aliases.errorsOnly &&
				matchedNoRows(resolved)
			) {
				resolved = yield* run({ ...resolvedQuery, spanNameContains: true })
				decisions.push(
					`span_name: no span is named exactly "${params.span_name}"; matched as a case-insensitive substring instead`,
				)
			}

			const signalHints = isEmptyResult(resolved)
				? yield* emptyResultHints(
						{
							service: params.service,
							environments:
								params.source === "product_events" ? undefined : params.environments,
							attributeKey:
								params.source === "product_events" ? undefined : params.attribute_key,
							spanName: params.source === "traces" ? params.span_name : undefined,
						},
						{ startTime: st, endTime: et },
						{
							traceKeys: params.source === "traces" || params.source === "logs",
							source: params.source === "logs" ? "logs" : "traces",
						},
					)
				: []
			// A distinct count is empty for events that exist but carry no such identity.
			const emptyHints =
				isEmptyResult(resolved) && params.source === "product_events" && DISTINCT_METRICS.has(metric)
					? [
							...signalHints,
							`metric=${metric} counts only events that carry that identity. An event sent for the account alone (a billing webhook) has a group id and no user: check with metric="count", and count accounts with metric="groups".`,
						]
					: signalHints

			const asked = queryContextOf(params, resolvedQuery)
			const queryContext: Output["queryContext"] = {
				...asked,
				...(declaredUnit === "" ? undefined : { metricUnit: declaredUnit }),
				...(declaredUnit !== "" && (asked.environments?.length ?? 0) > 0
					? { metricUnitAcrossEnvironments: true }
					: undefined),
				...(declared.alsoDeclared.length === 0
					? undefined
					: { metricUnitsAlsoDeclared: declared.alsoDeclared }),
				...(declared.unread ? { metricUnitUnread: true } : undefined),
				...Option.match(Option.fromUndefinedOr(spaceAggregation), {
					onNone: () => undefined,
					onSome: (spaceAggregation) => ({ spaceAggregation }),
				}),
			}
			const readsSessions =
				params.source === "product_events" &&
				(Rec.keys(sessionFiltersOf(params)).length > 0 ||
					Arr.contains(Rec.keys(SESSION_FILTERS), params.group_by ?? ""))
			const nowMs = yield* Clock.currentTimeMillis
			const sessionsKeptDays = yield* readHorizonDays("sessions")
			const sessionNote = sessionRetentionNote(
				{ startTime: st, endTime: et },
				nowMs,
				readsSessions,
				sessionsKeptDays,
			)
			const warnings = [
				...metricsWarningsFor(params, metric),
				...(sessionNote === undefined ? [] : [sessionNote]),
			]
			return {
				timeRange: { start: st, end: et },
				kind: params.kind,
				metric,
				...Option.match(Option.fromUndefinedOr(params.group_by), {
					onNone: () => undefined,
					onSome: (group_by) => ({ groupBy: group_by }),
				}),
				...(decisions.length > 0 ? { decisions } : undefined),
				...(warnings.length > 0 ? { warnings } : undefined),
				queryContext,
				// Two units declared in range: the values read may be in either, so no scale is claimed.
				unit:
					declared.alsoDeclared.length > 0
						? "number"
						: inferQueryDataUnit(
								params.source,
								metric,
								queryContext.metricName,
								declaredUnit,
								spaceAggregation,
							),
				...(total === undefined ? undefined : { total }),
				result: resolved,
				...(emptyHints.length > 0 ? { emptyHints } : undefined),
			}
		}),
		render: renderQueryData,
	})
}
