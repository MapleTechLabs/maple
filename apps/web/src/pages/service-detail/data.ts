// Row schemas of the service page's reads (mirroring the web-data types): the Overview, the tabs and
// the deploy and endpoint drawers.
import { Schema } from "effect"
import { RUNTIME_IDS } from "@maple/domain/runtime-metrics"
import { DetailPoint, Release } from "../../kit/service-metrics/points"

/** `ServiceDetailOverviewResult`: the charts, the release timeline and the switcher's options. */
export const OverviewData = Schema.Struct({
	points: Schema.Array(DetailPoint),
	releases: Schema.Array(Release),
	environments: Schema.Array(Schema.String),
})
export type OverviewData = typeof OverviewData.Type

export const RefinementPoint = Schema.Struct({ bucket: Schema.String, throughput: Schema.Number })
export type RefinementPoint = typeof RefinementPoint.Type
/** The `ErrorIssueDocument` fields an issue row reads. */
export const Issue = Schema.Struct({
	id: Schema.String,
	title: Schema.String,
	severity: Schema.NullOr(Schema.String),
	occurrenceCount: Schema.Number,
	firstSeenAt: Schema.String,
	lastSeenAt: Schema.String,
})
export type Issue = typeof Issue.Type

const UsageTotals = Schema.Struct({
	logs: Schema.Number,
	traces: Schema.Number,
	metrics: Schema.Number,
	dataSize: Schema.Number,
})
export type UsageTotals = typeof UsageTotals.Type
export const Usage = Schema.Struct({ totals: UsageTotals, previous: Schema.NullOr(UsageTotals) })
export type Usage = typeof Usage.Type

/** `ServiceWorkload` (@maple/web-data/warehouse/service-infra). */
export const Workload = Schema.Struct({
	workloadKind: Schema.Literals(["deployment", "statefulset", "daemonset", "unknown"]),
	workloadName: Schema.String,
	namespace: Schema.String,
	clusterName: Schema.String,
	podCount: Schema.Number,
	avgCpuLimitUtilization: Schema.NullOr(Schema.Number),
	avgMemoryLimitUtilization: Schema.NullOr(Schema.Number),
})
export type Workload = typeof Workload.Type

/** `getProfile`'s answer: the heaviest stacks of one sample type; null when the service sent no profiles. */
export const ServiceProfile = Schema.NullOr(
	Schema.Struct({
		sampleType: Schema.String,
		sampleUnit: Schema.String,
		/** Every stack in the window, including those past the read's cap. */
		totalValue: Schema.Number,
		totalStacks: Schema.Number,
		/** The summed length of the profiled windows: CPU time over it is average cores. */
		durationNano: Schema.Number,
		truncated: Schema.Boolean,
		/** Every sample type the service sent in the window, heaviest first: the picker's options. */
		sampleTypes: Schema.Array(
			Schema.Struct({ sampleType: Schema.String, sampleUnit: Schema.String, value: Schema.Number }),
		),
		/** The window's processes, pods and threads: what the filters offer. */
		dimensions: Schema.Struct({
			instances: Schema.Array(Schema.String),
			pods: Schema.Array(Schema.String),
			threads: Schema.Array(Schema.String),
		}),
		stacks: Schema.Array(
			Schema.Struct({
				frames: Schema.Array(Schema.String),
				files: Schema.Array(Schema.String),
				lines: Schema.Array(Schema.Number),
				value: Schema.Number,
			}),
		),
	}),
)
export type ServiceProfile = typeof ServiceProfile.Type

/** The three sortable tables of the tabs. */
export const SortTable = Schema.Literals(["operations", "endpoints", "dependencies"])
export type SortTable = typeof SortTable.Type

/** `ServiceOperation` (@maple/web-data/warehouse/service-operations). */
export const Operation = Schema.Struct({
	spanName: Schema.String,
	spanCount: Schema.Number,
	estimatedSpanCount: Schema.Number,
	errorCount: Schema.Number,
	estimatedErrorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	sparkline: Schema.Array(Schema.Struct({ bucket: Schema.String, count: Schema.Number })),
})
export type Operation = typeof Operation.Type

/** `ServiceEndpoint` (@maple/web-data/warehouse/service-endpoints). */
export const Endpoint = Schema.Struct({
	spanName: Schema.String,
	method: Schema.String,
	route: Schema.String,
	spanCount: Schema.Number,
	estimatedSpanCount: Schema.Number,
	errorCount: Schema.Number,
	estimatedErrorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	p99DurationMs: Schema.Number,
	/** Spans in buckets written after the status counters existed; below `spanCount` the mix is partial. */
	httpClassifiedSpanCount: Schema.Number,
	httpStatusCount: Schema.Number,
	http4xxCount: Schema.Number,
	http5xxCount: Schema.Number,
	requestBodyBytes: Schema.Number,
	requestBodyCount: Schema.Number,
})
export type Endpoint = typeof Endpoint.Type

/** `ServiceApiTotals`: every HTTP endpoint of the service merged. */
export const ApiTotals = Schema.Struct({
	spanCount: Schema.Number,
	estimatedSpanCount: Schema.Number,
	httpClassifiedSpanCount: Schema.Number,
	httpStatusCount: Schema.Number,
	http4xxCount: Schema.Number,
	http5xxCount: Schema.Number,
	requestBodyBytes: Schema.Number,
	requestBodyCount: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	p99DurationMs: Schema.Number,
})
export type ApiTotals = typeof ApiTotals.Type

/** `ServiceApiBucket`: one bucket of one endpoint, or of all of them when `spanName` is empty. */
export const ApiBucket = Schema.Struct({
	bucket: Schema.String,
	spanName: Schema.String,
	estimatedSpanCount: Schema.Number,
	/** 0 when the bucket predates the status counters: its status mix is unknown. */
	httpClassifiedSpanCount: Schema.Number,
	httpStatusCount: Schema.Number,
	http4xxCount: Schema.Number,
	http5xxCount: Schema.Number,
	requestBodyBytes: Schema.Number,
	p50DurationMs: Schema.Number,
	p95DurationMs: Schema.Number,
	p99DurationMs: Schema.Number,
})
export type ApiBucket = typeof ApiBucket.Type

/** `getServiceApiOverview`'s answer: the KPI strip and the responses chart. */
export const ApiOverview = Schema.Struct({
	totals: ApiTotals,
	previous: Schema.NullOr(ApiTotals),
	buckets: Schema.Array(ApiBucket),
})
export type ApiOverview = typeof ApiOverview.Type

/** `ServiceEndpointStatusRow`: one (endpoint, status code, error.type) of the window. */
export const StatusRow = Schema.Struct({
	spanName: Schema.String,
	httpStatusCode: Schema.String,
	errorType: Schema.String,
	spanCount: Schema.Number,
	estimatedSpanCount: Schema.Number,
})
export type StatusRow = typeof StatusRow.Type

/** `ServiceEndpointDetail`: the drawer's distribution, body sizes, clients and slowest requests. */
export const EndpointDetail = Schema.Struct({
	latencyQuantileLevels: Schema.Array(Schema.Number),
	latencyQuantilesMs: Schema.Array(Schema.Number),
	body: Schema.NullOr(
		Schema.Struct({
			p50Bytes: Schema.Number,
			p95Bytes: Schema.Number,
			maxBytes: Schema.Number,
			count: Schema.Number,
		}),
	),
	userAgents: Schema.Array(Schema.Struct({ value: Schema.String, count: Schema.NullOr(Schema.Number) })),
	slowest: Schema.Array(
		Schema.Struct({
			traceId: Schema.String,
			timestamp: Schema.String,
			durationMs: Schema.Number,
			httpStatusCode: Schema.String,
			bodyBytes: Schema.NullOr(Schema.Number),
		}),
	),
})
export type EndpointDetail = typeof EndpointDetail.Type

const EdgeStats = {
	callCount: Schema.Number,
	estimatedCallCount: Schema.Number,
	errorCount: Schema.Number,
	errorRate: Schema.Number,
	avgDurationMs: Schema.Number,
	maxDurationMs: Schema.Number,
	hasSampling: Schema.Boolean,
	samplingWeight: Schema.Number,
}

/** `ServiceEdge` (service-map.ts). */
export const ServiceEdge = Schema.Struct({
	sourceService: Schema.String,
	targetService: Schema.String,
	...EdgeStats,
})
export type ServiceEdge = typeof ServiceEdge.Type

/** `ServiceDbEdge` (service-map.ts). */
export const DbEdge = Schema.Struct({
	sourceService: Schema.String,
	dbSystem: Schema.String,
	dbNamespace: Schema.String,
	p95DurationMs: Schema.Number,
	...EdgeStats,
})
export type DbEdge = typeof DbEdge.Type

/** `ServiceExternalEdge` (service-external-edges.ts). */
export const ExternalEdge = Schema.Struct({
	sourceService: Schema.String,
	targetType: Schema.Literals(["http", "messaging", "rpc"]),
	targetSystem: Schema.String,
	targetName: Schema.String,
	p95DurationMs: Schema.Number,
	...EdgeStats,
})
export type ExternalEdge = typeof ExternalEdge.Type

/** One runtime series of the Overview's Runtime card (`getServiceRuntimePanel`). */
export const RuntimeSeries = Schema.Struct({
	id: Schema.String,
	label: Schema.String,
	hint: Schema.String,
	unit: Schema.Literals(["bytes", "seconds", "count", "ratio", "bytes_per_second", "per_second"]),
	aggregation: Schema.Literals(["avg", "max", "rate", "p99"]),
	metricName: Schema.String,
	points: Schema.Array(Schema.Struct({ bucket: Schema.String, value: Schema.Number })),
})
export type RuntimeSeries = typeof RuntimeSeries.Type

/** The service's language runtime and its series; null when the runtime is unknown. */
export const RuntimeMetrics = Schema.NullOr(
	Schema.Struct({
		runtime: Schema.Literals(RUNTIME_IDS),
		version: Schema.String,
		/** The catalog lists none of the runtime's names, none a series reads, or one a series reads. */
		reports: Schema.Literals(["none", "uncharted", "charted"]),
		series: Schema.Array(RuntimeSeries),
	}),
)
export type RuntimeMetrics = typeof RuntimeMetrics.Type

/** `getServiceDependenciesBundle`'s answer. */
export const DependencyBundle = Schema.Struct({
	serviceEdges: Schema.Array(ServiceEdge),
	dbEdges: Schema.Array(DbEdge),
	externalEdges: Schema.Array(ExternalEdge),
})
export type DependencyBundle = typeof DependencyBundle.Type

/** `DeployVerificationRow`: a deploy's first minutes against the minutes before it. */
export const DeployRow = Schema.Struct({
	serviceName: Schema.String,
	environment: Schema.String,
	commitSha: Schema.String,
	firstSeen: Schema.String,
	afterSpans: Schema.Number,
	afterErrors: Schema.Number,
	afterP95Ms: Schema.Number,
	beforeSpans: Schema.Number,
	beforeErrors: Schema.Number,
	beforeP95Ms: Schema.Number,
})
export type DeployRow = typeof DeployRow.Type

export const ServiceDeploys = Schema.Struct({
	deploys: Schema.Array(DeployRow),
	verifyWindowSeconds: Schema.Number,
	/** The window end this answer was read up to: a refresh in flight must not age its verdicts. */
	readUntil: Schema.String,
})
export type ServiceDeploys = typeof ServiceDeploys.Type
