import { Schema } from "effect"
import { BoundaryDeploy, OutputPagination, OutputTimeRange } from "./shared"
import { InfraEntityRow, InfraKindSection } from "./infra"

export const ListServicesOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	total: Schema.Number,
	services: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			throughput: Schema.Number.annotate({ description: "Entry span count over the window" }),
			errorRate: Schema.Number,
			p95Ms: Schema.Number,
			/** The main `service.namespace` of each of the service's environments, busiest first. Absent when it sets none. */
			namespaces: Schema.optionalKey(Schema.Array(Schema.String)),
		}),
	),
	environment: Schema.optionalKey(Schema.String),
	/** The `service.namespace` the list was limited to. */
	namespace: Schema.optionalKey(Schema.String),
})

export const DiagnoseServiceTraceRow = Schema.Struct({
	traceId: Schema.String,
	rootSpanName: Schema.String,
	durationMs: Schema.Number,
	spanCount: Schema.Number,
	services: Schema.Array(Schema.String),
	hasError: Schema.Boolean,
	startTime: Schema.optionalKey(Schema.String),
	errorMessage: Schema.optionalKey(Schema.String),
	resourceAttributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})

export const DiagnoseServiceLogRow = Schema.Struct({
	timestamp: Schema.String,
	severityText: Schema.String,
	serviceName: Schema.String,
	body: Schema.String,
	traceId: Schema.optionalKey(Schema.String),
	spanId: Schema.optionalKey(Schema.String),
})

export const DiagnoseServiceOutput = Schema.Struct({
	serviceName: Schema.String,
	timeRange: OutputTimeRange,
	health: Schema.Struct({
		throughput: Schema.Number,
		errorRate: Schema.Number,
		errorCount: Schema.Number,
		p50Ms: Schema.Number,
		p95Ms: Schema.Number,
		p99Ms: Schema.Number,
		apdex: Schema.Number,
	}),
	topErrors: Schema.Array(
		Schema.Struct({ fingerprintHash: Schema.String, label: Schema.String, count: Schema.Number }),
	),
	recentTraces: Schema.Array(DiagnoseServiceTraceRow),
	recentLogs: Schema.Array(DiagnoseServiceLogRow),
	environment: Schema.optionalKey(Schema.String),
	/** Where the service runs, from the Kubernetes workload its spans name. Absent without k8s context. */
	infrastructure: Schema.optionalKey(
		Schema.Struct({
			workloads: Schema.Array(
				Schema.Struct({
					kind: Schema.String,
					name: Schema.String,
					namespace: Schema.String,
					cluster: Schema.optionalKey(Schema.String),
					podCount: Schema.Number,
					/** Average CPU / memory against the pods' limits, 0..1. Absent when no limit is set or no pod was seen. */
					cpu: Schema.optionalKey(Schema.Number),
					memory: Schema.optionalKey(Schema.Number),
				}),
			),
			/** The busiest pods of the dominant workload, closest to a limit first. */
			pods: Schema.Array(InfraEntityRow),
		}),
	),
	/** Set when the infrastructure lookup failed; the rest of the diagnosis still stands. */
	infrastructureError: Schema.optionalKey(Schema.String),
	/**
	 * Connected-platform entities behind the service: its Railway service or Cloudflare Worker (same
	 * name) and the PlanetScale databases it calls. Absent when none match.
	 */
	platform: Schema.optionalKey(Schema.Array(InfraKindSection)),
	platformError: Schema.optionalKey(Schema.String),
})

export const GetServiceTopOperationsOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	serviceName: Schema.String,
	environment: Schema.optionalKey(Schema.String),
	metric: Schema.String,
	total: Schema.Number,
	/** The service has more operations than `limit` returned. */
	hasMore: Schema.optionalKey(Schema.Boolean),
	operations: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Number })),
})

export const ServiceMapEdgeRow = Schema.Struct({
	sourceService: Schema.String,
	targetService: Schema.String,
	callCount: Schema.Number,
	errorCount: Schema.Number,
	avgDurationMs: Schema.Number,
	/** Slowest call in the window, not a percentile: the edge rollup stores a max. */
	maxDurationMs: Schema.Number,
})

export const ServiceMapOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	edges: Schema.Array(ServiceMapEdgeRow),
	serviceCount: Schema.Number,
	service: Schema.optionalKey(Schema.String),
	environment: Schema.optionalKey(Schema.String),
})

export const ServiceDependencyRow = Schema.Struct({
	kind: Schema.Literals(["service", "database", "http", "rpc", "messaging"]),
	/** A `service.name`, a database (its namespace, else its system), a host, an RPC service or a destination. */
	name: Schema.String,
	/** The database, RPC or messaging system. Absent for a service or an HTTP host. */
	system: Schema.optionalKey(Schema.String),
	callCount: Schema.Number,
	/** Calls scaled by sampling weight. Equal to `callCount` when nothing was sampled. */
	estimatedCallCount: Schema.Number,
	errorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	/** Absent where the edge rollup holds no percentile: every service edge. */
	p95DurationMs: Schema.optionalKey(Schema.Number),
	/** Slowest call in the window, not a percentile. */
	maxDurationMs: Schema.Number,
})

export const ServiceDependenciesOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	service: Schema.String,
	environment: Schema.optionalKey(Schema.String),
	direction: Schema.Literals(["outbound", "inbound", "both"]),
	/** What the service calls, busiest first. */
	outbound: Schema.Array(ServiceDependencyRow),
	/** The services that call it, busiest first. */
	inbound: Schema.Array(ServiceDependencyRow),
	/** A direction held more rows than `limit` returned. */
	truncated: Schema.Boolean,
})

export const ListMetricsMetricRow = Schema.Struct({
	metricName: Schema.String,
	metricType: Schema.String,
	serviceName: Schema.String,
	metricUnit: Schema.String,
	/** What the metric measures, as its instrumentation declared it. Absent when it declared nothing. */
	metricDescription: Schema.optionalKey(Schema.String),
	isMonotonic: Schema.Boolean,
	/**
	 * How the metric's points report: `cumulative` (running totals), `delta` (changes), or both when
	 * its sources disagree in the window. Absent when unknown: a gauge, or hours from before it was recorded.
	 */
	temporalities: Schema.optionalKey(Schema.Array(Schema.Literals(["delta", "cumulative"]))),
	dataPointCount: Schema.Number,
	/** The names query_promql reads it by, one per component (`_bucket`, `_count`, `_sum` for a histogram). */
	promqlNames: Schema.Array(Schema.String),
})

export const ListMetricsOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	pagination: Schema.optionalKey(OutputPagination),
	summary: Schema.Array(
		Schema.Struct({
			metricType: Schema.String,
			metricCount: Schema.Number,
			dataPointCount: Schema.Number,
		}),
	),
	metrics: Schema.Array(ListMetricsMetricRow),
	/** The filters that applied. `summary` is scoped by `service` alone. */
	filters: Schema.optionalKey(
		Schema.Struct({
			service: Schema.optionalKey(Schema.String),
			search: Schema.optionalKey(Schema.String),
			metricType: Schema.optionalKey(Schema.String),
		}),
	),
})

const CountedName = Schema.Struct({ name: Schema.String, count: Schema.Number })

export const ExploreAttributesOutput = Schema.Struct({
	source: Schema.String,
	scope: Schema.optionalKey(Schema.String),
	key: Schema.optionalKey(Schema.String),
	timeRange: OutputTimeRange,
	keys: Schema.optionalKey(Schema.Array(Schema.Struct({ key: Schema.String, count: Schema.Number }))),
	values: Schema.optionalKey(Schema.Array(Schema.Struct({ value: Schema.String, count: Schema.Number }))),
	/** source=services only: the environments and commit SHAs `keys` also lists, prefixed. */
	environments: Schema.optionalKey(Schema.Array(CountedName)),
	commitShas: Schema.optionalKey(Schema.Array(CountedName)),
	service: Schema.optionalKey(Schema.String),
	/** source=metrics: the metric the keys/values were scoped to, and its type. */
	metricName: Schema.optionalKey(Schema.String),
	metricType: Schema.optionalKey(Schema.String),
	/** source=product_events: the event the props were read from, when one was named. */
	eventName: Schema.optionalKey(Schema.String),
	/** What the listing leaves out or could not apply, one line each (source=logs). */
	notes: Schema.optionalKey(Schema.Array(Schema.String)),
})

const PeriodTraffic = {
	httpRequests: Schema.Number.annotate({ description: "Sampling-weighted HTTP server request count" }),
	httpRequestsPerSecond: Schema.Number,
	entrySpansPerSecond: Schema.Number,
}

const PeriodServiceStats = Schema.Struct({
	...PeriodTraffic,
	throughput: Schema.Number.annotate({
		description:
			"Legacy observed entry span count for the whole window. Use httpRequestsPerSecond for HTTP throughput.",
	}),
	errorRate: Schema.Number,
	p95Ms: Schema.Number,
})
/** Summed over the same per-service entry-span rows, scoped to `service` when set. */
const PeriodOverallStats = Schema.Struct({
	...PeriodTraffic,
	totalSpans: Schema.Number,
	totalErrors: Schema.Number,
	errorRate: Schema.Number,
})

export const ComparePeriodsOutput = Schema.Struct({
	currentPeriod: OutputTimeRange,
	previousPeriod: OutputTimeRange,
	overall: Schema.Struct({ current: PeriodOverallStats, previous: PeriodOverallStats }),
	services: Schema.Array(
		Schema.Struct({
			name: Schema.String,
			current: PeriodServiceStats,
			previous: PeriodServiceStats,
			/** Regression flags: error_rate_up, latency_up, throughput_drop. */
			flags: Schema.optionalKey(
				Schema.Array(Schema.Literals(["error_rate_up", "latency_up", "throughput_drop"])),
			),
		}),
	),
	service: Schema.optionalKey(Schema.String),
	environment: Schema.optionalKey(Schema.String),
})

const OperationWindowStats = Schema.Struct({
	/** Sampling-weighted span count. */
	spans: Schema.Number,
	/** Error spans over spans, 0 to 1. */
	errorRate: Schema.Number,
	p95Ms: Schema.Number,
})

export const OperationFlag = Schema.Literals([
	"new",
	"gone",
	"volume_up",
	"volume_down",
	"errors_up",
	"errors_down",
	"slower",
	"faster",
])

const OperationWindow = Schema.Struct({
	timeRange: OutputTimeRange,
	spans: Schema.Number,
	operations: Schema.Number,
})

export const CompareOperationsOutput = Schema.Struct({
	service: Schema.String,
	environment: Schema.optionalKey(Schema.String),
	before: OperationWindow,
	after: OperationWindow,
	deploy: Schema.optionalKey(BoundaryDeploy),
	operations: Schema.Array(
		Schema.Struct({
			operation: Schema.String,
			flags: Schema.Array(OperationFlag),
			before: OperationWindowStats,
			after: OperationWindowStats,
		}),
	),
	/** Every changed operation, before the limit cut `operations`. */
	changed: Schema.Number,
	/** Operations in either window with no significant change. */
	unchanged: Schema.Number,
})

export const QueryDataUnitSchema = Schema.Literals([
	"duration_ms",
	"duration_us",
	"duration_s",
	"duration_ns",
	/** A 0 to 1 ratio. */
	"percent",
	/** Already a percentage, 0 to 100 (a metric declared in `%`). */
	"percent_100",
	"number",
	"bytes",
	"requests_per_sec",
])

export const QueryDataQueryContextSchema = Schema.Struct({
	source: Schema.Literals(["traces", "logs", "metrics", "product_events"]),
	serviceName: Schema.optionalKey(Schema.String),
	eventName: Schema.optionalKey(Schema.String),
	eventKind: Schema.optionalKey(Schema.String),
	host: Schema.optionalKey(Schema.String),
	pagePath: Schema.optionalKey(Schema.String),
	/** product_events: the session dimensions filtered on, by parameter name (`country`, `utm_source`...). */
	sessionFilters: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	/** product_events: the numeric property a `sum`/`avg`/percentile metric read. */
	valueAttribute: Schema.optionalKey(Schema.String),
	spanName: Schema.optionalKey(Schema.String),
	rootSpansOnly: Schema.optionalKey(Schema.Boolean),
	/** traces: only spans with status Error were counted. */
	errorsOnly: Schema.optionalKey(Schema.Boolean),
	environments: Schema.optionalKey(Schema.Array(Schema.String)),
	commitShas: Schema.optionalKey(Schema.Array(Schema.String)),
	severity: Schema.optionalKey(Schema.String),
	metricName: Schema.optionalKey(Schema.String),
	metricType: Schema.optionalKey(Schema.String),
	/** The unit the metric declares (UCUM: `s`, `By`, `{request}`), as the monitored system sent it. */
	metricUnit: Schema.optionalKey(Schema.String),
	/** Other units declared for this metric in range, by any service: some values may be in one of these. */
	metricUnitsAlsoDeclared: Schema.optionalKey(Schema.Array(Schema.String)),
	/** True when the declared unit could not be read: the unit shown is a guess, not a confirmed absence. */
	metricUnitUnread: Schema.optionalKey(Schema.Boolean),
	/** True with `environments` set: the unit is declared in some environment, not confirmed for those asked for. */
	metricUnitAcrossEnvironments: Schema.optionalKey(Schema.Boolean),
	/** metrics on a sum or gauge: how the series of one group were combined. */
	spaceAggregation: Schema.optionalKey(Schema.String),
	attributeFilters: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				key: Schema.String,
				value: Schema.optionalKey(Schema.String),
				values: Schema.optionalKey(Schema.Array(Schema.String)),
				mode: Schema.String,
				negated: Schema.optionalKey(Schema.Boolean),
			}),
		),
	),
	apdexThresholdMs: Schema.optionalKey(Schema.Number),
	bucketSeconds: Schema.optionalKey(Schema.Number),
	limit: Schema.optionalKey(Schema.Number),
})

export const QueryDataOutput = Schema.Struct({
	timeRange: OutputTimeRange,
	kind: Schema.String,
	metric: Schema.String,
	groupBy: Schema.optionalKey(Schema.String),
	/** Defaults the tool applied, one line each. */
	decisions: Schema.optionalKey(Schema.Array(Schema.String)),
	/** Caveats that change how the numbers read (e.g. sum over a cumulative counter). */
	warnings: Schema.optionalKey(Schema.Array(Schema.String)),
	queryContext: QueryDataQueryContextSchema,
	/** `number` also when the metric declares more than one unit in range (`metricUnitsAlsoDeclared`): no scale is claimed. */
	unit: QueryDataUnitSchema,
	/**
	 * product_events timeseries with no group_by: the metric over the whole window. For a distinct
	 * count (users, groups...) this is not the sum of the buckets.
	 */
	total: Schema.optionalKey(Schema.Number),
	result: Schema.Union([
		Schema.Struct({
			kind: Schema.Literal("timeseries"),
			data: Schema.Array(
				Schema.Struct({ bucket: Schema.String, series: Schema.Record(Schema.String, Schema.Number) }),
			),
		}),
		Schema.Struct({
			kind: Schema.Literal("breakdown"),
			data: Schema.Array(Schema.Struct({ name: Schema.String, value: Schema.Number })),
		}),
	]),
	/** On an empty result: filter values that do not exist in the window, with close matches. */
	emptyHints: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** A column name the warehouse rejected and the one `run_sql` reran with. */
export const RunSqlRewrite = Schema.Struct({
	from: Schema.String,
	to: Schema.String,
	/** Why the server changed it, when `from` is more than a misspelt column. */
	reason: Schema.optionalKey(Schema.String),
})

export const RunSqlOutput = Schema.Struct({
	rowCount: Schema.Number,
	columns: Schema.Array(Schema.String),
	/** Returned rows, capped for the response. */
	rows: Schema.Array(Schema.Record(Schema.String, Schema.Json)),
	/** True when `rows` was cut below the full result set. */
	truncated: Schema.Boolean,
	timeRange: OutputTimeRange,
	/** Character cap the rendered table clips each cell to. */
	maxCellChars: Schema.optionalKey(Schema.Number),
	/** False when the SQL used no time macro and so picked its own range. */
	windowApplied: Schema.optionalKey(Schema.Boolean),
	/** The fully macro-expanded SQL that was executed, only when asked for (`show_sql`). */
	expandedSql: Schema.optionalKey(Schema.String),
	/** The result stopped at the 1,000-row cap, so more rows may exist. */
	atRowCap: Schema.optionalKey(Schema.Boolean),
	/** The `limit` the call set; when `rowCount` reaches it, more rows may exist. */
	limit: Schema.optionalKey(Schema.Number),
	/** What the server changed in the SQL before (re)running it: misspelt columns, keyword aliases, unreadable `SELECT *`. */
	rewrites: Schema.optionalKey(Schema.Array(RunSqlRewrite)),
	/** Tables read that live only in Maple's managed warehouse; set on an empty result. */
	managedOnlyTables: Schema.optionalKey(Schema.Array(Schema.String)),
})

export const DescribeWarehouseTablesOutput = Schema.Struct({
	/** Every table, when none was asked for by name. */
	tables: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				name: Schema.String,
				description: Schema.optionalKey(Schema.String),
				columnCount: Schema.Number,
				/** The column `$__timeFilter` belongs on. */
				timeColumn: Schema.optionalKey(Schema.String),
			}),
		),
	),
	/** The tables asked for by name, with their columns and notes. */
	described: Schema.optionalKey(
		Schema.Array(
			Schema.Struct({
				name: Schema.String,
				description: Schema.optionalKey(Schema.String),
				columns: Schema.Array(
					Schema.Struct({
						name: Schema.String,
						type: Schema.String,
						jsonPath: Schema.optionalKey(Schema.String),
					}),
				),
				sortingKey: Schema.optionalKey(Schema.Array(Schema.String)),
				notes: Schema.optionalKey(Schema.Array(Schema.String)),
			}),
		),
	),
})
