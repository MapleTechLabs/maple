import { Number as Num, Schema, Array as Arr, String as Str } from "effect"
import {
	ALERT_REDUCERS,
	QUERY_BUILDER_DATA_SOURCES,
	QUERY_BUILDER_METRIC_TYPES,
	QUERY_BUILDER_SPACE_AGGREGATIONS,
} from "@maple/query-model"
import { PublicHttpErrorBodySchema } from "./http/error-policy"
import {
	CommitSha,
	DeploymentEnvironment,
	FingerprintHash,
	MetricName,
	ServiceName,
	ServiceNamespace,
	SpanName,
	StatusCode,
	TraceId,
} from "@maple/primitives"
import { WireRow } from "./wire"

const dateTimePattern = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,9})?$/

export const TinybirdDateTime = Schema.String.check(Schema.isPattern(dateTimePattern)).pipe(
	Schema.annotate({
		identifier: "TinybirdDateTime",
		description: "Date time string in YYYY-MM-DD HH:mm:ss[.fffffffff] format",
	}),
)

/** Timeseries bucket width in whole seconds, greater than zero. */
export const BucketSeconds = Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)).pipe(
	Schema.annotate({
		identifier: "BucketSeconds",
		description: "Timeseries bucket width in whole seconds, greater than zero.",
	}),
)

export const TracesMetric = Schema.Literals([
	"count",
	"avg_duration",
	"p50_duration",
	"p95_duration",
	"p99_duration",
	"error_rate",
	"apdex",
])
export type TracesMetric = typeof TracesMetric.Type

/** How each series is reduced within a bucket (the time aggregation). */
export const MetricsMetric = Schema.Literals([
	"avg",
	"sum",
	"min",
	"max",
	"count",
	"latest",
	"rate",
	"increase",
	"p50",
	"p75",
	"p90",
	"p95",
	"p99",
])
export type MetricsMetric = typeof MetricsMetric.Type

/**
 * The quantile each percentile aggregation reads. On a histogram it is
 * estimated from the merged buckets; on a gauge or sum it is the quantile of
 * each series' samples in the bucket.
 */
export const METRICS_PERCENTILES = {
	p50: 0.5,
	p75: 0.75,
	p90: 0.9,
	p95: 0.95,
	p99: 0.99,
} as const satisfies Partial<Record<MetricsMetric, number>>
export type MetricsPercentile = keyof typeof METRICS_PERCENTILES

export const isMetricsPercentile = (metric: MetricsMetric): metric is MetricsPercentile =>
	metric in METRICS_PERCENTILES

/**
 * How the per-series values of one group are combined (the space aggregation).
 * Absent means `defaultSpaceAggregation(metric)`. Histograms ignore it: their
 * buckets merge across series.
 */
export const MetricsSpaceAggregation = Schema.Literals(QUERY_BUILDER_SPACE_AGGREGATIONS)
export type MetricsSpaceAggregation = typeof MetricsSpaceAggregation.Type

export const defaultSpaceAggregation = (metric: MetricsMetric): MetricsSpaceAggregation =>
	metric === "avg" || metric === "min" || metric === "max"
		? metric
		: // Per-series percentiles do not add up; their average is the neutral reading.
			isMetricsPercentile(metric)
			? "avg"
			: "sum"

/** Group-by keys per query across `groupByAttributeKeys` and `groupByResourceAttributeKeys`. */
export const MAX_METRICS_GROUP_BY_KEYS = 5

export const MetricType = Schema.Literals(QUERY_BUILDER_METRIC_TYPES)
export type MetricType = typeof MetricType.Type

const attributeFilterFields = {
	key: Schema.String,
	value: Schema.optional(Schema.String),
	/** Candidate set for `mode: "in"`. Ignored by every other mode, which read `value`. */
	values: Schema.optional(Schema.Array(Schema.String)),
	/** `has` matches when the JSON array stored in the attribute contains `value`. */
	mode: Schema.Literals(["equals", "exists", "gt", "gte", "lt", "lte", "contains", "in", "has"]),
	negated: Schema.optional(Schema.Boolean),
}

/** One attribute predicate, the member type of an `or` group. */
export const AttributeFilterLeaf = Schema.Struct(attributeFilterFields)
export type AttributeFilterLeaf = typeof AttributeFilterLeaf.Type

export const AttributeFilter = Schema.Struct({
	...attributeFilterFields,
	/**
	 * Alternatives on the same attribute map: the filter matches when it, or any
	 * of these, matches. A where-clause `(a = 1 OR b = 2)` group. Filters stay
	 * AND-ed with each other.
	 */
	or: Schema.optional(Schema.Array(AttributeFilterLeaf)),
})
export type AttributeFilter = typeof AttributeFilter.Type

export const TracesMatchModes = Schema.Struct({
	serviceName: Schema.optional(Schema.Literals(["contains"])),
	spanName: Schema.optional(Schema.Literals(["contains"])),
	deploymentEnv: Schema.optional(Schema.Literals(["contains"])),
	serviceNamespace: Schema.optional(Schema.Literals(["contains"])),
})
export type TracesMatchModes = typeof TracesMatchModes.Type

export const TRACES_NUMERIC_AGGREGATION_FNS = ["avg", "sum", "min", "max", "p50", "p95", "p99"] as const
export const TracesNumericAggregationFn = Schema.Literals(TRACES_NUMERIC_AGGREGATION_FNS)
export type TracesNumericAggregationFn = typeof TracesNumericAggregationFn.Type

export const TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH = 256

/** Chart `fn` over a numeric span attribute (`SpanAttributes[key]`) instead of the span count. */
export const TracesNumericAggregation = Schema.Struct({
	key: Schema.String.check(
		Schema.isMinLength(1),
		Schema.isTrimmed(),
		Schema.isMaxLength(TRACES_NUMERIC_ATTRIBUTE_KEY_MAX_LENGTH),
	),
	fn: TracesNumericAggregationFn,
})
export type TracesNumericAggregation = typeof TracesNumericAggregation.Type

export const TracesFilters = Schema.Struct({
	serviceName: Schema.optional(ServiceName),
	spanName: Schema.optional(SpanName),
	/**
	 * Multi-value spelling of `serviceName` / `spanName`, compiled to `IN (...)`.
	 * The scalar fields stay for the dashboard DSL, MCP tools and alert rules that
	 * only ever select one; when both are present the array wins. `matchModes`
	 * "contains" only applies to the single-value case — a substring form of an
	 * N-value IN has no meaning.
	 */
	serviceNames: Schema.optional(Schema.Array(ServiceName)),
	spanNames: Schema.optional(Schema.Array(SpanName)),
	statusCode: Schema.optional(Schema.Literals(StatusCode.literals)),
	/**
	 * Entry spans only: `SpanKind IN ('Server', 'Consumer') OR ParentSpanId = ''`, the
	 * `IsEntryPoint` set the rollups store. Not trace roots only; the name is historical.
	 */
	rootSpansOnly: Schema.optional(Schema.Boolean),
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	namespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	commitShas: Schema.optional(Schema.Array(CommitSha)),
	groupByAttributeKeys: Schema.optional(Schema.Array(Schema.String)),
	// Resource-attribute counterpart of `groupByAttributeKeys` for groupBy "attribute":
	// groups by a ResourceAttributes key (deployment.environment, k8s.pod.name, ...).
	groupByResourceAttributeKey: Schema.optional(Schema.String),
	errorsOnly: Schema.optional(Schema.Boolean),
	minDurationMs: Schema.optional(Schema.Number),
	maxDurationMs: Schema.optional(Schema.Number),
	matchModes: Schema.optional(TracesMatchModes),
	attributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	resourceAttributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	excludedServiceNames: Schema.optional(Schema.Array(ServiceName)),
	excludedSpanNames: Schema.optional(Schema.Array(SpanName)),
	excludedEnvironments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	excludedNamespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	excludedCommitShas: Schema.optional(Schema.Array(CommitSha)),
	// The spec keeps `metric: "count"`; this replaces the charted value.
	numericAggregation: Schema.optionalKey(TracesNumericAggregation),
})
export type TracesFilters = typeof TracesFilters.Type

export const LogsFilters = Schema.Struct({
	serviceName: Schema.optional(ServiceName),
	severity: Schema.optional(Schema.String),
	/**
	 * Multi-value spellings of `serviceName` / `severity`, compiled to `IN (...)`. The scalar fields
	 * stay for the dashboard DSL, MCP tools and alert rules that only ever select one; the array
	 * wins when present. Same contract as `TracesFilters.serviceNames`.
	 */
	serviceNames: Schema.optional(Schema.Array(ServiceName)),
	severities: Schema.optional(Schema.Array(Schema.String)),
	minSeverity: Schema.optional(Schema.Number),
	traceId: Schema.optional(TraceId),
	spanId: Schema.optional(Schema.String),
	search: Schema.optional(Schema.String),
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	deploymentEnvMatchMode: Schema.optional(Schema.Literal("contains")),
	namespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	namespaceMatchMode: Schema.optional(Schema.Literal("contains")),
	attributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	resourceAttributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	excludedServiceNames: Schema.optional(Schema.Array(ServiceName)),
	excludedSeverities: Schema.optional(Schema.Array(Schema.String)),
	excludedEnvironments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	excludedNamespaces: Schema.optional(Schema.Array(ServiceNamespace)),
	// groupBy "attribute" groups by this LogAttributes key; "resource_attribute" by the
	// ResourceAttributes key, on timeseries and breakdowns. Same field names as MetricsFilters.
	groupByAttributeKey: Schema.optional(Schema.String),
	groupByResourceAttributeKey: Schema.optional(Schema.String),
})
export type LogsFilters = typeof LogsFilters.Type

export const ErrorsFilters = Schema.Struct({
	rootOnly: Schema.optional(Schema.Boolean),
	services: Schema.optional(Schema.Array(ServiceName)),
	deploymentEnvs: Schema.optional(Schema.Array(DeploymentEnvironment)),
	fingerprintHashes: Schema.optional(Schema.Array(FingerprintHash)),
	// The sidebar's "Error Type" facet, matched against the stored ErrorLabel.
	errorLabels: Schema.optional(Schema.Array(Schema.String)),
	// The sidebar's "Version" facet, matched against ServiceVersion.
	serviceVersions: Schema.optional(Schema.Array(Schema.String)),
	excludedServices: Schema.optional(Schema.Array(ServiceName)),
	excludedDeploymentEnvs: Schema.optional(Schema.Array(DeploymentEnvironment)),
	excludedErrorLabels: Schema.optional(Schema.Array(Schema.String)),
	excludedServiceVersions: Schema.optional(Schema.Array(Schema.String)),
})
export type ErrorsFilters = typeof ErrorsFilters.Type

export const MetricsFilters = Schema.Struct({
	metricName: MetricName,
	// Optional set of candidate names matched with `MetricName IN (...)`, used to
	// resolve a metric whose exact name is one of a few known spellings (e.g. the
	// SpanMetrics `calls` counter as `span.metrics.calls` or `calls`) without a
	// separate catalog round-trip. When present it supersedes the scalar
	// `metricName` in the WHERE clause; `metricName` stays the required canonical.
	metricNames: Schema.optional(Schema.Array(MetricName)),
	metricType: MetricType,
	serviceName: Schema.optional(ServiceName),
	// Metrics tables have no pre-extracted DeploymentEnv column, so this lowers to
	// a predicate on `DEPLOYMENT_ENV_SQL` over `ResourceAttributes` — either
	// semconv spelling of the key (see `metricsTimeseriesQuery`). Same field name
	// as TracesFilters/LogsFilters.
	environments: Schema.optional(Schema.Array(DeploymentEnvironment)),
	groupByAttributeKey: Schema.optional(Schema.String),
	// Resource-attribute counterpart of `groupByAttributeKey` — groups by a
	// ResourceAttributes key (host.name, k8s.pod.name, …) instead of a datapoint
	// Attributes key. Required when groupBy includes "resource_attribute".
	groupByResourceAttributeKey: Schema.optional(Schema.String),
	// Several keys of each kind, grouped together (`namespace · job`). Supersede
	// the singular keys above when present.
	groupByAttributeKeys: Schema.optional(Schema.Array(Schema.String)),
	groupByResourceAttributeKeys: Schema.optional(Schema.Array(Schema.String)),
	attributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	resourceAttributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
})
export type MetricsFilters = typeof MetricsFilters.Type

/** Aggregations over a numeric `track()` prop; each needs `filters.valueAttributeKey`. */
export const PRODUCT_EVENTS_NUMERIC_METRICS = ["sum", "avg", "min", "max", "p50", "p95", "p99"] as const
export type ProductEventsNumericMetric = (typeof PRODUCT_EVENTS_NUMERIC_METRICS)[number]

export const ProductEventsMetric = Schema.Literals([
	"count",
	"sessions",
	"persons",
	"users",
	"visitors",
	"groups",
	...PRODUCT_EVENTS_NUMERIC_METRICS,
])
export type ProductEventsMetric = typeof ProductEventsMetric.Type

/** Dimensions of the event's session (`session_replays`); a row with no session groups as unset. */
export const PRODUCT_EVENTS_SESSION_GROUP_BY = [
	"country",
	"referrer_host",
	"utm_source",
	"utm_medium",
	"utm_campaign",
	"device_type",
	"browser",
	"os",
] as const
export type ProductEventsSessionGroupBy = (typeof PRODUCT_EVENTS_SESSION_GROUP_BY)[number]

export const PRODUCT_EVENTS_GROUP_BY = [
	"event_name",
	"kind",
	"source",
	"host",
	"page_path",
	"service",
	"group",
	"attribute",
	"user_property",
	"group_property",
	...PRODUCT_EVENTS_SESSION_GROUP_BY,
] as const
export const ProductEventsGroupBy = Schema.Literals(PRODUCT_EVENTS_GROUP_BY)
export type ProductEventsGroupBy = typeof ProductEventsGroupBy.Type

export const ProductEventKind = Schema.Literals(["navigation", "custom", "screen"])
export type ProductEventKind = typeof ProductEventKind.Type

export const ProductEventSource = Schema.Literals(["browser", "server", "mobile", "trace"])
export type ProductEventSource = typeof ProductEventSource.Type

/**
 * Filters over `product_events`. The event-side fields lower to predicates on
 * the row; the session-side fields (`referrerHost`, `country`, `utm*`, …) are
 * `session_replays` dimensions and lower to a `SessionId` semi-join, the same
 * one the `/analytics` page uses, so server rows with no session drop out
 * whenever one of them is set.
 */
export const ProductEventsFilters = Schema.Struct({
	eventNames: Schema.optional(Schema.Array(Schema.String)),
	kinds: Schema.optional(Schema.Array(ProductEventKind)),
	sources: Schema.optional(Schema.Array(ProductEventSource)),
	hosts: Schema.optional(Schema.Array(Schema.String)),
	pagePaths: Schema.optional(Schema.Array(Schema.String)),
	serviceNames: Schema.optional(Schema.Array(Schema.String)),
	userIds: Schema.optional(Schema.Array(Schema.String)),
	groupIds: Schema.optional(Schema.Array(Schema.String)),
	excludedEventNames: Schema.optional(Schema.Array(Schema.String)),
	excludedKinds: Schema.optional(Schema.Array(ProductEventKind)),
	excludedSources: Schema.optional(Schema.Array(ProductEventSource)),
	excludedHosts: Schema.optional(Schema.Array(Schema.String)),
	excludedPagePaths: Schema.optional(Schema.Array(Schema.String)),
	excludedServiceNames: Schema.optional(Schema.Array(Schema.String)),
	/** `track()` props, matched on the `Attributes` map. */
	attributeFilters: Schema.optional(Schema.Array(AttributeFilter)),
	/** Required when `groupBy` includes `attribute`. */
	groupByAttributeKey: Schema.optional(Schema.String),
	/**
	 * User properties (`identify()` traits, `set` / `set_once` writes), matched on the event's
	 * user at the property's current value. A negated filter also keeps events with no user.
	 */
	userPropertyFilters: Schema.optional(Schema.Array(AttributeFilter)),
	/** Account properties (`group_set` writes, the group's name), matched on the event's group. */
	groupPropertyFilters: Schema.optional(Schema.Array(AttributeFilter)),
	/** Required when `groupBy` includes `user_property`. */
	groupByUserPropertyKey: Schema.optional(Schema.String),
	/** Required when `groupBy` includes `group_property`. */
	groupByGroupPropertyKey: Schema.optional(Schema.String),
	/** The numeric prop a `sum`/`avg`/`min`/`max`/percentile metric reads; required by those. */
	valueAttributeKey: Schema.optional(Schema.String),
	referrerHost: Schema.optional(Schema.String),
	country: Schema.optional(Schema.String),
	deviceType: Schema.optional(Schema.String),
	browserName: Schema.optional(Schema.String),
	osName: Schema.optional(Schema.String),
	language: Schema.optional(Schema.String),
	utmSource: Schema.optional(Schema.String),
	utmMedium: Schema.optional(Schema.String),
	utmCampaign: Schema.optional(Schema.String),
	visitorType: Schema.optional(Schema.Literals(["new", "returning"])),
})
export type ProductEventsFilters = typeof ProductEventsFilters.Type

export const TracesTimeseriesQuery = Schema.Struct({
	kind: Schema.Literal("timeseries"),
	source: Schema.Literal("traces"),
	metric: TracesMetric,
	allMetrics: Schema.optional(Schema.Boolean),
	apdexThresholdMs: Schema.optional(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))),
	groupBy: Schema.optional(
		Schema.Array(
			Schema.Literals(["service", "span_name", "status_code", "http_method", "attribute", "none"]),
		),
	),
	filters: Schema.optional(TracesFilters),
	bucketSeconds: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
	// Opt-in top-N series cap: keep only the N largest groups (by total count
	// across buckets). Avoids fetching the long tail of a high-cardinality
	// group-by. Ignored when there is no real group-by.
	seriesLimit: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
})
export type TracesTimeseriesQuery = typeof TracesTimeseriesQuery.Type

export const LogsTimeseriesQuery = Schema.Struct({
	kind: Schema.Literal("timeseries"),
	source: Schema.Literal("logs"),
	metric: Schema.Literal("count"),
	// "attribute" and "resource_attribute" read the key from `filters`, as the breakdown does.
	groupBy: Schema.optional(
		Schema.Array(Schema.Literals(["service", "severity", "attribute", "resource_attribute", "none"])),
	),
	filters: Schema.optional(LogsFilters),
	bucketSeconds: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
	// Opt-in top-N series cap: keep only the N largest groups (by total count
	// across buckets). Ignored when there is no real group-by.
	seriesLimit: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
})
export type LogsTimeseriesQuery = typeof LogsTimeseriesQuery.Type

export const MetricsTimeseriesQuery = Schema.Struct({
	kind: Schema.Literal("timeseries"),
	source: Schema.Literal("metrics"),
	metric: MetricsMetric,
	spaceAggregation: Schema.optional(MetricsSpaceAggregation),
	groupBy: Schema.optional(
		Schema.Array(Schema.Literals(["service", "attribute", "resource_attribute", "none"])),
	),
	filters: MetricsFilters,
	bucketSeconds: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
	seriesLimit: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
})
export type MetricsTimeseriesQuery = typeof MetricsTimeseriesQuery.Type

export const ProductEventsTimeseriesQuery = Schema.Struct({
	kind: Schema.Literal("timeseries"),
	source: Schema.Literal("product_events"),
	metric: ProductEventsMetric,
	groupBy: Schema.optional(Schema.Array(Schema.Literals([...PRODUCT_EVENTS_GROUP_BY, "none"]))),
	filters: Schema.optional(ProductEventsFilters),
	bucketSeconds: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
	seriesLimit: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
})
export type ProductEventsTimeseriesQuery = typeof ProductEventsTimeseriesQuery.Type

export const TracesBreakdownQuery = Schema.Struct({
	kind: Schema.Literal("breakdown"),
	source: Schema.Literal("traces"),
	metric: TracesMetric,
	apdexThresholdMs: Schema.optional(Schema.Number.check(Schema.isFinite(), Schema.isGreaterThan(0))),
	groupBy: Schema.Literals(["service", "span_name", "status_code", "http_method", "attribute"]),
	filters: Schema.optional(TracesFilters),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
	),
})
export type TracesBreakdownQuery = typeof TracesBreakdownQuery.Type

export const LogsBreakdownQuery = Schema.Struct({
	kind: Schema.Literal("breakdown"),
	source: Schema.Literal("logs"),
	metric: Schema.Literal("count"),
	groupBy: Schema.Literals(["service", "severity", "attribute", "resource_attribute"]),
	filters: Schema.optional(LogsFilters),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
	),
})
export type LogsBreakdownQuery = typeof LogsBreakdownQuery.Type

export const MetricsBreakdownQuery = Schema.Struct({
	kind: Schema.Literal("breakdown"),
	source: Schema.Literal("metrics"),
	metric: MetricsMetric,
	spaceAggregation: Schema.optional(MetricsSpaceAggregation),
	groupBy: Schema.Literals(["service", "attribute", "resource_attribute"]),
	filters: MetricsFilters,
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
	),
})
export type MetricsBreakdownQuery = typeof MetricsBreakdownQuery.Type

export const ProductEventsBreakdownQuery = Schema.Struct({
	kind: Schema.Literal("breakdown"),
	source: Schema.Literal("product_events"),
	metric: ProductEventsMetric,
	groupBy: ProductEventsGroupBy,
	filters: Schema.optional(ProductEventsFilters),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
	),
})
export type ProductEventsBreakdownQuery = typeof ProductEventsBreakdownQuery.Type

// Batched preview series for the metrics-explorer browse grid: one query
// returns a small timeseries per metric name (matched with `MetricName IN`),
// so a page of sparkline cards costs one scan per metric type instead of one
// query per card.
export const MetricsSparklinesQuery = Schema.Struct({
	kind: Schema.Literal("sparklines"),
	source: Schema.Literal("metrics"),
	metricType: MetricType,
	metricNames: Schema.Array(MetricName),
	bucketSeconds: Schema.optional(Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0))),
})
export type MetricsSparklinesQuery = typeof MetricsSparklinesQuery.Type

/**
 * The deepest offset the trace list reads. The client pages by rows consumed (noise
 * traces are dropped after the read), so it must stop on this, not on rows shown.
 * Stage 1 only reads the three light sort columns, so a deep offset stays cheap.
 */
export const MAX_TRACES_LIST_OFFSET = 2_000

export const TracesListRoot = Schema.Literals(["stored", "missing", "any"])
export type TracesListRoot = typeof TracesListRoot.Type

export const TracesListQuery = Schema.Struct({
	kind: Schema.Literal("list"),
	source: Schema.Literal("traces"),
	/**
	 * One row per TraceId (real span count, wall-clock duration, every
	 * participating service) instead of one row per entry-point span. Grouped
	 * rows have a different shape — see the `groupByTrace` branch of the list
	 * dispatch. Ignores `cursor`; pages with `offset`.
	 */
	groupByTrace: Schema.optionalKey(Schema.Boolean),
	filters: Schema.optional(TracesFilters),
	columns: Schema.optional(Schema.Array(Schema.String)),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(200)),
	),
	offset: Schema.optional(
		Schema.Number.check(
			Schema.isInt(),
			Schema.isGreaterThanOrEqualTo(0),
			Schema.isLessThanOrEqualTo(MAX_TRACES_LIST_OFFSET),
		),
	),
	cursor: Schema.optional(Schema.String),
	/** `spanCount` needs `groupByTrace` and reads the trace index (see `root`). */
	sortBy: Schema.optional(Schema.Literals(["timestamp", "durationMs", "spanCount"])),
	sortDir: Schema.optional(Schema.Literals(["asc", "desc"])),
	/**
	 * Grouped list only. Which traces to list by whether their root span is stored: `stored`
	 * (the default), `missing` for traces with no stored root, `any` for both. `missing`,
	 * `any`, a span count bound and the `spanCount` sort read the trace index, which costs
	 * more than the default list, cannot sort by `durationMs`, and with `missing` or `any`
	 * applies only service filters (to any span of the trace).
	 */
	root: Schema.optional(TracesListRoot),
	/** Grouped list only: traces with at least / at most this many spans. */
	minSpanCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
	maxSpanCount: Schema.optional(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
})
export type TracesListQuery = typeof TracesListQuery.Type

export const LogsListQuery = Schema.Struct({
	kind: Schema.Literal("list"),
	source: Schema.Literal("logs"),
	filters: Schema.optional(LogsFilters),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(200)),
	),
	cursor: Schema.optional(Schema.String),
})
export type LogsListQuery = typeof LogsListQuery.Type

export const ProductEventsListQuery = Schema.Struct({
	kind: Schema.Literal("list"),
	source: Schema.Literal("product_events"),
	filters: Schema.optional(ProductEventsFilters),
	columns: Schema.optional(Schema.Array(Schema.String)),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(200)),
	),
})
export type ProductEventsListQuery = typeof ProductEventsListQuery.Type

export const AttributeKeysQuery = Schema.Struct({
	kind: Schema.Literal("attributeKeys"),
	source: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
	/** `user` / `group` (product_events only): the users' or accounts' property keys. */
	scope: Schema.optional(Schema.Literals(["span", "resource", "user", "group"])),
	// Scope metrics-source discovery to a single metric (reads the raw metric
	// table instead of the org-wide hourly rollup). Both fields must be set.
	metricName: Schema.optional(Schema.String),
	metricType: Schema.optional(MetricType),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500)),
	),
})
export type AttributeKeysQuery = typeof AttributeKeysQuery.Type

// Scopes a facets query to a single dimension so only that UNION branch runs
// (dashboard variables need one dropdown list, not the full facet sidebar).
export const TracesFacetDimension = Schema.Literals([
	"service",
	"spanName",
	"httpMethod",
	"httpStatus",
	"deploymentEnv",
	"serviceNamespace",
	// Traces by whether their root span is stored (`stored`, `missing`, `unknown`). Read from
	// the trace index only when asked for by name, and only under service filters.
	"root",
])
export type TracesFacetDimension = typeof TracesFacetDimension.Type

export const LogsFacetDimension = Schema.Literals(["severity", "service", "deploymentEnv", "namespace"])
export type LogsFacetDimension = typeof LogsFacetDimension.Type

export const TracesFacetsQuery = Schema.Struct({
	kind: Schema.Literal("facets"),
	source: Schema.Literal("traces"),
	filters: Schema.optional(TracesFilters),
	facet: Schema.optional(TracesFacetDimension),
})
export type TracesFacetsQuery = typeof TracesFacetsQuery.Type

export const LogsFacetsQuery = Schema.Struct({
	kind: Schema.Literal("facets"),
	source: Schema.Literal("logs"),
	filters: Schema.optional(LogsFilters),
	facet: Schema.optional(LogsFacetDimension),
})
export type LogsFacetsQuery = typeof LogsFacetsQuery.Type

export const ErrorsFacetsQuery = Schema.Struct({
	kind: Schema.Literal("facets"),
	source: Schema.Literal("errors"),
	filters: Schema.optional(ErrorsFilters),
})
export type ErrorsFacetsQuery = typeof ErrorsFacetsQuery.Type

export const ServicesFacetsQuery = Schema.Struct({
	kind: Schema.Literal("facets"),
	source: Schema.Literal("services"),
})
export type ServicesFacetsQuery = typeof ServicesFacetsQuery.Type

export const TracesStatsQuery = Schema.Struct({
	kind: Schema.Literal("stats"),
	source: Schema.Literal("traces"),
	filters: Schema.optional(TracesFilters),
})
export type TracesStatsQuery = typeof TracesStatsQuery.Type

export const AttributeValuesQuery = Schema.Struct({
	kind: Schema.Literal("attributeValues"),
	source: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
	/** `user` / `group` (product_events only): a user or account property's current values. */
	scope: Schema.Literals(["span", "resource", "log", "metric", "event", "user", "group"]),
	attributeKey: Schema.String,
	// Scope metrics-source discovery to a single metric (see AttributeKeysQuery),
	// or to several metrics of one `metricType` with `metricNames`. Scoped metric
	// discovery reads `ResourceAttributes` for the `resource` scope.
	metricName: Schema.optional(Schema.String),
	metricNames: Schema.optional(
		Schema.Array(Schema.String).check(Schema.isMinLength(1), Schema.isMaxLength(20)),
	),
	metricType: Schema.optional(MetricType),
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(500)),
	),
})
export type AttributeValuesQuery = typeof AttributeValuesQuery.Type

/**
 * Prometheus `label/<label>/values?match[]=<match>` over the metric tables: the same discovery
 * PromQL panels read by, so an imported `label_values(metric, label)` names what panels see.
 * Answers with an `attributeValues` result.
 */
export const PromqlLabelValuesQuery = Schema.Struct({
	kind: Schema.Literal("promqlLabelValues"),
	source: Schema.Literal("metrics"),
	label: Schema.String.check(Schema.isMaxLength(256)),
	match: Schema.optional(Schema.String.check(Schema.isMaxLength(4096))),
})
export type PromqlLabelValuesQuery = typeof PromqlLabelValuesQuery.Type

/** The instrumentation scopes (library name and version) that emitted one metric over the window. */
export const MetricScopesQuery = Schema.Struct({
	kind: Schema.Literal("metricScopes"),
	source: Schema.Literal("metrics"),
	metricName: Schema.String,
	metricType: MetricType,
	limit: Schema.optional(
		Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(100)),
	),
})
export type MetricScopesQuery = typeof MetricScopesQuery.Type

export const LogsCountQuery = Schema.Struct({
	kind: Schema.Literal("count"),
	source: Schema.Literal("logs"),
	filters: Schema.optional(LogsFilters),
})
export type LogsCountQuery = typeof LogsCountQuery.Type

export const QuerySpec = Schema.Union([
	TracesTimeseriesQuery,
	LogsTimeseriesQuery,
	MetricsTimeseriesQuery,
	ProductEventsTimeseriesQuery,
	TracesBreakdownQuery,
	LogsBreakdownQuery,
	MetricsBreakdownQuery,
	ProductEventsBreakdownQuery,
	MetricsSparklinesQuery,
	TracesListQuery,
	LogsListQuery,
	ProductEventsListQuery,
	AttributeKeysQuery,
	TracesFacetsQuery,
	LogsFacetsQuery,
	ErrorsFacetsQuery,
	ServicesFacetsQuery,
	TracesStatsQuery,
	AttributeValuesQuery,
	PromqlLabelValuesQuery,
	MetricScopesQuery,
	LogsCountQuery,
])
export type QuerySpec = typeof QuerySpec.Type

// The aggregation arms by `source:kind`, so a decode failure can be reported
// against the arm the caller targeted instead of a dump of every union member.
const QUERY_SPEC_ARMS = new Map<string, Schema.ConstraintDecoder<unknown>>([
	["traces:timeseries", TracesTimeseriesQuery],
	["logs:timeseries", LogsTimeseriesQuery],
	["metrics:timeseries", MetricsTimeseriesQuery],
	["product_events:timeseries", ProductEventsTimeseriesQuery],
	["traces:breakdown", TracesBreakdownQuery],
	["logs:breakdown", LogsBreakdownQuery],
	["metrics:breakdown", MetricsBreakdownQuery],
	["product_events:breakdown", ProductEventsBreakdownQuery],
])

// Split-and-trim instead of a whitespace regex: linear on any input.
const oneLine = (message: string): string =>
	Arr.join(
		Arr.filter(
			Arr.map(Str.split("\n")(message), (line) => Str.trim(line)),
			(line) => line.length > 0,
		),
		" ",
	)

/**
 * One actionable line for a `QuerySpec` decode failure: the targeted arm's own
 * issue (`for source=metrics kind=breakdown: Expected ... at ["metric"]`).
 */
export const describeQuerySpecDecodeError = (raw: unknown, unionMessage: string): string => {
	const source = typeof raw === "object" && raw !== null && "source" in raw ? raw.source : undefined
	const kind = typeof raw === "object" && raw !== null && "kind" in raw ? raw.kind : undefined
	const arm = QUERY_SPEC_ARMS.get(`${String(source)}:${String(kind)}`)
	if (arm === undefined) return `Invalid query specification: ${oneLine(unionMessage)}`
	const result = Schema.decodeUnknownResult(arm)(raw)
	const detail = result._tag === "Failure" ? oneLine(result.failure.message) : oneLine(unionMessage)
	return `Invalid query for source=${String(source)} kind=${String(kind)}: ${detail}`
}

export class QueryEngineExecuteRequest extends Schema.Class<QueryEngineExecuteRequest>(
	"QueryEngineExecuteRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	query: QuerySpec,
}) {}

export const TimeseriesPoint = Schema.Struct({
	bucket: Schema.String,
	series: Schema.Record(Schema.String, Schema.Number),
})
export type TimeseriesPoint = typeof TimeseriesPoint.Type

export const BreakdownItem = Schema.Struct({
	name: Schema.String,
	value: Schema.Number,
})
export type BreakdownItem = typeof BreakdownItem.Type

export const ListRow = WireRow
export type ListRow = typeof ListRow.Type

export const AttributeKeyItem = Schema.Struct({
	key: Schema.String,
	count: Schema.Number,
})
export type AttributeKeyItem = typeof AttributeKeyItem.Type

export const FacetItem = Schema.Struct({
	facetType: Schema.String,
	name: Schema.String,
	count: Schema.Number,
})
export type FacetItem = typeof FacetItem.Type

export const DurationStats = Schema.Struct({
	minDurationMs: Schema.Number,
	maxDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
})
export type DurationStats = typeof DurationStats.Type

export const AttributeValueItem = Schema.Struct({
	value: Schema.String,
	count: Schema.Number,
})
export type AttributeValueItem = typeof AttributeValueItem.Type

/** One instrumentation scope; a datapoint sent without one has an empty name and version. */
export const MetricScopeItem = Schema.Struct({
	name: Schema.String,
	version: Schema.String,
	count: Schema.Number,
})
export type MetricScopeItem = typeof MetricScopeItem.Type

export const SparklinePoint = Schema.Struct({
	bucket: Schema.String,
	avgValue: Schema.Number,
	sumValue: Schema.Number,
	dataPointCount: Schema.Number,
})
export type SparklinePoint = typeof SparklinePoint.Type

export const SparklineSeries = Schema.Struct({
	metricName: Schema.String,
	points: Schema.Array(SparklinePoint),
})
export type SparklineSeries = typeof SparklineSeries.Type

export const QueryEngineResult = Schema.Union([
	Schema.Struct({
		kind: Schema.Literal("timeseries"),
		source: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
		data: Schema.Array(TimeseriesPoint),
	}),
	Schema.Struct({
		kind: Schema.Literal("breakdown"),
		source: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
		data: Schema.Array(BreakdownItem),
	}),
	Schema.Struct({
		kind: Schema.Literal("list"),
		source: Schema.Literals(["traces", "logs", "product_events"]),
		data: Schema.Array(ListRow),
	}),
	Schema.Struct({
		kind: Schema.Literal("attributeKeys"),
		source: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
		data: Schema.Array(AttributeKeyItem),
	}),
	Schema.Struct({
		kind: Schema.Literal("facets"),
		source: Schema.Literals(["traces", "logs", "errors", "services"]),
		data: Schema.Array(FacetItem),
	}),
	Schema.Struct({
		kind: Schema.Literal("stats"),
		source: Schema.Literal("traces"),
		data: DurationStats,
	}),
	Schema.Struct({
		kind: Schema.Literal("attributeValues"),
		source: Schema.Literals(QUERY_BUILDER_DATA_SOURCES),
		data: Schema.Array(AttributeValueItem),
	}),
	Schema.Struct({
		kind: Schema.Literal("metricScopes"),
		source: Schema.Literal("metrics"),
		data: Schema.Array(MetricScopeItem),
	}),
	Schema.Struct({
		kind: Schema.Literal("count"),
		source: Schema.Literal("logs"),
		data: Schema.Struct({ total: Schema.Number }),
	}),
	Schema.Struct({
		kind: Schema.Literal("sparklines"),
		source: Schema.Literal("metrics"),
		data: Schema.Array(SparklineSeries),
	}),
])
export type QueryEngineResult = typeof QueryEngineResult.Type

export class QueryEngineExecuteResponse extends Schema.Class<QueryEngineExecuteResponse>(
	"QueryEngineExecuteResponse",
)({
	result: QueryEngineResult,
}) {}

// The dashboard fans out one query per widget, and each used to be its own
// POST — plus its own CORS preflight — against a worker pinned to us-east-1.
// The batch endpoint collapses a render pass into a single round trip.

/**
 * Max queries per batch.
 *
 * Deliberately equal to the server's fan-out concurrency (`QE_BATCH_CONCURRENCY`
 * in `apps/api/src/routes/query-engine-batch.ts`), so one batch is exactly ONE
 * wave. That matters because delivery is currently all-or-nothing: the caller
 * gets every result together, so a batch resolves at the speed of its slowest
 * member. Per-query p95 is ~5s against a p50 of ~250-600ms, so the more queries
 * share a batch, the likelier one tail query gates the whole render — a batch of
 * 12 would run three waves and would very often be gated.
 *
 * Raise this only once `/execute-batch` streams its outcomes (per-query events
 * settled as they complete), which removes the all-or-nothing coupling entirely.
 */
export const QUERY_ENGINE_BATCH_MAX = 4

/** A per-item failure uses the same complete public body as a failed HTTP response. */
export const QueryEngineBatchFailure = PublicHttpErrorBodySchema
export type QueryEngineBatchFailure = typeof QueryEngineBatchFailure.Type

/**
 * Per-item outcome. Deliberately part of the SUCCESS type: one failing widget
 * must not fail the other queries sharing its request.
 */
export const QueryEngineBatchOutcome = Schema.Union([
	Schema.Struct({ outcome: Schema.Literal("success"), result: QueryEngineResult }),
	Schema.Struct({ outcome: Schema.Literal("failure"), error: QueryEngineBatchFailure }),
])
export type QueryEngineBatchOutcome = typeof QueryEngineBatchOutcome.Type

export class QueryEngineExecuteBatchRequest extends Schema.Class<QueryEngineExecuteBatchRequest>(
	"QueryEngineExecuteBatchRequest",
)({
	requests: Schema.Array(QueryEngineExecuteRequest).check(
		Schema.isMinLength(1),
		Schema.isMaxLength(QUERY_ENGINE_BATCH_MAX),
	),
}) {}

export class QueryEngineExecuteBatchResponse extends Schema.Class<QueryEngineExecuteBatchResponse>(
	"QueryEngineExecuteBatchResponse",
)({
	/** Positionally aligned with the request's `requests`. */
	results: Schema.Array(QueryEngineBatchOutcome),
}) {}

/**
 * The alert-rule spelling of the shared reducer table in `@maple/query-model`.
 * `ALERT_REDUCER_TO_SERIES_REDUCER` maps each of these onto the widget spelling
 * (`STAT_AGGREGATES`); the two sets stay distinct because `"identity"` and
 * `"first"` coincide only on a one-bucket window.
 */
export const QueryEngineAlertReducer = Schema.Literals(ALERT_REDUCERS).annotate({
	identifier: "@maple/QueryEngineAlertReducer",
})
export type QueryEngineAlertReducer = typeof QueryEngineAlertReducer.Type

export const QueryEngineSampleCountStrategy = Schema.Literals([
	"trace_count",
	"metric_data_points",
	"log_count",
	"product_event_count",
]).annotate({
	identifier: "@maple/QueryEngineSampleCountStrategy",
})
export type QueryEngineSampleCountStrategy = typeof QueryEngineSampleCountStrategy.Type

/**
 * What an empty window evaluates to: `skip` the check, read it as `zero`, or
 * `alert`, which counts it as a breach so a rule that goes blind opens an incident.
 */
export const QueryEngineNoDataBehavior = Schema.Literals(["skip", "zero", "alert"]).annotate({
	identifier: "@maple/QueryEngineNoDataBehavior",
})
export type QueryEngineNoDataBehavior = typeof QueryEngineNoDataBehavior.Type

export const QueryEngineAlertObservation = Schema.Struct({
	value: Schema.NullOr(Schema.Number),
	sampleCount: Schema.Number,
	hasData: Schema.Boolean,
	label: Schema.optional(Schema.String),
})
export type QueryEngineAlertObservation = typeof QueryEngineAlertObservation.Type

export class QueryEngineEvaluateRequest extends Schema.Class<QueryEngineEvaluateRequest>(
	"QueryEngineEvaluateRequest",
)({
	startTime: TinybirdDateTime,
	endTime: TinybirdDateTime,
	query: QuerySpec,
	reducer: QueryEngineAlertReducer,
	sampleCountStrategy: QueryEngineSampleCountStrategy,
}) {}

export class QueryEngineEvaluateResponse extends Schema.Class<QueryEngineEvaluateResponse>(
	"QueryEngineEvaluateResponse",
)({
	value: Schema.NullOr(Schema.Number),
	sampleCount: Schema.Number,
	hasData: Schema.Boolean,
	reason: Schema.optional(Schema.String),
	reducer: QueryEngineAlertReducer,
	observations: Schema.Array(QueryEngineAlertObservation),
}) {}

/**
 * Compiled, evaluation-ready form of an alert rule's query.
 *
 * - `kind: "spec"` — a structured QueryEngine `QuerySpec` (built from a query
 *   builder draft or one of the canned signal types).
 * - `kind: "raw_sql"` — user-authored ClickHouse SQL with macros.
 *   `query`/`sampleCountStrategy` are null; the alert value comes from the
 *   `value` column convention.
 *
 * Both are evaluated by the same `QueryEngineService.evaluate`: the plan is
 * lowered to an `AlertBucketSource` (see `planEvaluateSource`), which is the
 * only place the evaluation path inspects `kind` at all.
 */
export class CompiledAlertQueryPlan extends Schema.Class<CompiledAlertQueryPlan>("CompiledAlertQueryPlan")({
	kind: Schema.Literals(["spec", "raw_sql"]),
	query: Schema.NullOr(QuerySpec),
	rawSql: Schema.NullOr(Schema.String),
	reducer: QueryEngineAlertReducer,
	sampleCountStrategy: Schema.NullOr(QueryEngineSampleCountStrategy),
	noDataBehavior: QueryEngineNoDataBehavior,
}) {}

/**
 * The value the web-analytics acquisition breakdowns (`referrerHost`, `utm*`)
 * emit for a session whose column is empty — direct traffic for the referrer,
 * an untagged visit for UTM — and the value a filter sends back to select that
 * group.
 *
 * A sentinel rather than the raw `''` because the value has to survive a round
 * trip as a filter through a URL search param, the HTTP payload and an MCP tool
 * argument, and an empty string is dropped or defaulted at every one of those
 * boundaries. Parenthesised so it cannot collide with a real hostname and reads
 * as a marker wherever it shows up unlabelled.
 */
export const WEB_ANALYTICS_UNSET = "(none)"

/**
 * How far back "live" reaches: a session counts as happening now if it showed
 * activity within this many seconds.
 *
 * Shared by every surface that renders live-ness — the analytics badge, the
 * replay list's LIVE pill, the replay player's "still uploading" state — so the
 * copy ("in the last 5 minutes") and the window the query applies cannot drift
 * apart, and so two pages looking at one session cannot disagree about whether
 * it is live. `Status` alone answers a different question: it stays `active`
 * forever when a tab dies without sending its unload row.
 */
export const SESSION_LIVE_WINDOW_SECONDS = 300

/**
 * The browser SDK's hard cap on one session's lifetime (`@maple/browser-session`'s session record,
 * which keeps its own copy): a replay window never needs to reach further than this past its start.
 */
export const MAX_SESSION_MS = Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)

export {
	SESSION_QUALITY_TAGS,
	SESSION_TAG_THRESHOLDS,
	SESSION_TAGS,
	SessionTag,
	sessionTagsOf,
} from "./session-tags"
