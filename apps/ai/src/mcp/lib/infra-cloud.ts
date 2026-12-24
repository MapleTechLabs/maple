/**
 * AWS resources, Google Cloud workloads and Supabase projects for the infra tools: the reads behind
 * /infra/aws, /infra/gcp and /infra/supabase, flattened onto the shared infra row. A resource is
 * named as its page names it: the tab id (`resourceType`), then the first identity value.
 */
import {
	Array as Arr,
	DateTime,
	Effect,
	Number as Num,
	Option,
	Order,
	Record as Rec,
	String as Str,
} from "effect"
import type { GcpMetric } from "@maple/domain/gcp-metrics"
import type { OrgId } from "@maple/domain"
import { CH } from "@maple/query-engine"
import * as Integrations from "@maple/query-engine-integrations"
import { WarehouseExecutor } from "@maple/query-engine/observability"
import {
	isMissingAwsMetricsHourly,
	isMissingGcpMetricsHourly,
} from "@maple/backend-core/warehouse/missing-table"
import {
	AWS_INFRA_KIND_IDS,
	AWS_INFRA_KINDS,
	AWS_INFRA_RESOURCE_LIMIT,
	type AwsInfraKindId,
} from "@maple/domain/aws-infra"
import {
	GCP_INFRA_ROW_LIMIT,
	GCP_INFRA_SERVICE_IDS,
	GCP_INFRA_SERVICES,
	gcpInfraMetrics,
	type GcpInfraServiceId,
} from "@maple/domain/gcp-infra"
import type {
	InfraEntityRow,
	InfraKindSection,
	InfraReading,
	InfraSeriesStats,
	InfraSeriesUnit,
} from "@maple/mcp-outputs"
import type { ListProviderOptions, ProviderInspectResult } from "./infra-providers"
import {
	bucketSecondsFor,
	iso,
	matchesStatus,
	seriesStats,
	sortRows,
	type InfraFilters,
	type InfraWindow,
} from "./infra"

export const CLOUD_KINDS = ["aws_resources", "gcp_workloads", "supabase_projects"] as const
export type CloudKind = (typeof CLOUD_KINDS)[number]
export const isCloudKind = (kind: string): kind is CloudKind =>
	Arr.some(CLOUD_KINDS, (cloud) => cloud === kind)

export const CLOUD_ENTITY_KINDS = ["aws_resource", "gcp_workload", "supabase_project"] as const
export type CloudEntityKind = (typeof CLOUD_ENTITY_KINDS)[number]
export const isCloudEntityKind = (kind: string): kind is CloudEntityKind =>
	Arr.some(CLOUD_ENTITY_KINDS, (cloud) => cloud === kind)

/** The pages' tab ids, which is what `resource_type` takes. No id is shared between the two clouds. */
export const RESOURCE_TYPES = [...AWS_INFRA_KIND_IDS, ...GCP_INFRA_SERVICE_IDS] as const
export type ResourceType = (typeof RESOURCE_TYPES)[number]

/** Each cloud whose page has tabs: its list kind, its entity kind and the tab ids. */
const TAB_CLOUDS = [
	{ list: "aws_resources", entity: "aws_resource", tabs: AWS_INFRA_KIND_IDS },
	{ list: "gcp_workloads", entity: "gcp_workload", tabs: GCP_INFRA_SERVICE_IDS },
] as const

/** The cloud whose page has this tab, when `kind` (list or entity) is the other cloud's: that read can match nothing. */
export const cloudOfMisplacedTab = (kind: string | undefined, resourceType: string | undefined) => {
	const owner = Arr.findFirst(TAB_CLOUDS, (cloud) =>
		Arr.some<string>(cloud.tabs, (id) => id === resourceType),
	)
	const asked = Arr.findFirst(TAB_CLOUDS, (cloud) => cloud.list === kind || cloud.entity === kind)
	return Option.filter(owner, (cloud) => Option.isSome(asked) && asked.value !== cloud)
}

/** A row and the identity values its page keys it by, which the per-resource reads take back. */
interface CloudRow {
	readonly row: InfraEntityRow
	readonly keys: ReadonlyArray<string>
}

/** A static table read by a key that may not be in it. */
const lookup = <A>(table: Readonly<Record<string, A>>, key: string): Option.Option<A> => Rec.get(table, key)

interface Unit {
	readonly unit: InfraSeriesUnit
	readonly scale: number
}
const COUNT: Unit = { unit: "count", scale: 1 }
const PERCENT: Unit = { unit: "fraction", scale: 0.01 }
const BYTES: Unit = { unit: "bytes", scale: 1 }
const SECONDS: Unit = { unit: "seconds", scale: 1 }
const MILLIS: Unit = { unit: "ms", scale: 1 }

/** CloudWatch units of the AWS page's metrics; any other one is a count. */
const AWS_UNITS = {
	"aws.ecs.cpu_utilization": PERCENT,
	"aws.ecs.memory_utilization": PERCENT,
	"aws.ec2.cpu_utilization": PERCENT,
	"aws.ec2.network_in.sum": BYTES,
	"aws.ec2.network_out.sum": BYTES,
	"aws.application_elb.target_response_time": SECONDS,
	"aws.rds.cpu_utilization": PERCENT,
	"aws.rds.free_storage_space": BYTES,
	"aws.rds.freeable_memory": BYTES,
	"aws.lambda.duration": MILLIS,
	"aws.sqs.approximate_age_of_oldest_message": SECONDS,
} satisfies Record<string, Unit>
const awsUnit = (metric: string): Unit => Option.getOrElse(lookup(AWS_UNITS, metric), () => COUNT)

/** Google Cloud metrics carry their unit: a ratio, seconds, bytes, or a count of something. */
const GCP_UNITS = { "1": "fraction", s: "seconds", By: "bytes" } satisfies Record<string, InfraSeriesUnit>
const gcpUnit = (unit: string): InfraSeriesUnit =>
	Option.getOrElse(lookup<InfraSeriesUnit>(GCP_UNITS, unit), () => "count")

/** Thresholds of the AWS page's health badge, so a row reads here as it does there. */
const AWS_HOT = 0.8
const AWS_IDLE = 0.03
const AWS_ERROR_RATE = 0.01
const AWS_BACKED_UP_SECONDS = 300

type ReadingsByKey = Readonly<Record<string, InfraReading>>
const valueOf = (readings: ReadingsByKey, key: string): Option.Option<number> =>
	Option.map(Rec.get(readings, key), (reading) => reading.value)
const atLeast = (value: Option.Option<number>, threshold: number): boolean =>
	Option.exists(value, (v) => v >= threshold)

/** Errors of `total`, when there was traffic to have a rate of. */
const rateOf = (errors: number, total: Option.Option<number>): Option.Option<number> =>
	Option.map(
		Option.filter(total, (t) => t > 0),
		(t) => Num.divideUnsafe(errors, t),
	)

/** Why a resource needs a look, worst first: `crit`, `warn` or `idle`, then the page's reason. */
const awsAttention = (kind: AwsInfraKindId, readings: ReadingsByKey): string | undefined => {
	const cpu = valueOf(readings, "cpu")
	const memory = valueOf(readings, "memory")
	const count = (key: string) => Option.getOrElse(valueOf(readings, key), () => 0)
	const hot =
		atLeast(cpu, AWS_HOT) || atLeast(memory, AWS_HOT) ? "warn: CPU or memory above 80%" : undefined
	const idle =
		Option.exists(cpu, (v) => v < AWS_IDLE) && !atLeast(memory, Num.multiply(AWS_IDLE, 10))
			? "idle: CPU under 3% for the window"
			: undefined
	switch (kind) {
		case "ecs":
		case "rds":
			return hot ?? idle
		case "ec2":
			return count("statusFailed") > 0 ? "crit: status check failing" : (hot ?? idle)
		case "loadBalancers":
			return atLeast(
				rateOf(Num.sum(count("target5xx"), count("elb5xx")), valueOf(readings, "requests")),
				AWS_ERROR_RATE,
			)
				? "crit: 5xx at 1% of requests or more"
				: undefined
		case "lambda":
			return atLeast(rateOf(count("errors"), valueOf(readings, "invocations")), AWS_ERROR_RATE)
				? "crit: errors at 1% of invocations or more"
				: count("throttles") > 0
					? "warn: throttled"
					: undefined
		case "sqs":
			return atLeast(
				Option.flatMap(Rec.get(readings, "oldestAge"), (reading) =>
					Option.fromNullishOr(reading.peak),
				),
				AWS_BACKED_UP_SECONDS,
			)
				? "warn: oldest message waited over 5 min"
				: undefined
	}
}

interface AwsPoint {
	readonly keys: ReadonlyArray<string>
	readonly metric: string
	readonly total: number
	readonly samples: number
	readonly peak: number
	readonly lastSeen: DateTime.Utc
}

/** A sum reads as its total, a gauge as the mean of its points; both in the reading's unit. */
const awsReading = (table: "gauge" | "sum", point: AwsPoint): InfraReading => {
	const { unit, scale } = awsUnit(point.metric)
	const mean = point.samples > 0 ? Num.divideUnsafe(point.total, point.samples) : 0
	return {
		metric: point.metric,
		unit,
		value: Num.multiply(table === "sum" ? point.total : mean, scale),
		// A counter's highest minute says little next to its total.
		...(table === "gauge" ? { peak: Num.multiply(point.peak, scale) } : undefined),
	}
}

/** Keys cannot hold this, so joined keys tell two resources apart. */
const KEY_SEPARATOR = "\u0000"
const keyOf = (keys: ReadonlyArray<string>) => Arr.join(keys, KEY_SEPARATOR)
const present = (field: string, value: string | undefined) =>
	value === undefined || value === "" ? undefined : { [field]: value }
const newest = (points: ReadonlyArray<{ readonly lastSeen: DateTime.Utc }>) =>
	Option.map(
		Arr.head(
			Arr.sort(
				Arr.map(points, (point) => point.lastSeen),
				Order.flip(DateTime.Order),
			),
		),
		iso,
	)

/** One kind's resources, as `resourceViews` builds them for the AWS page. */
const awsRows = (kind: AwsInfraKindId, points: ReadonlyArray<AwsPoint>): ReadonlyArray<CloudRow> => {
	const definition = AWS_INFRA_KINDS[kind]
	const identity = definition.identity.length
	return Arr.map(Rec.values(Arr.groupBy(points, (point) => keyOf(point.keys))), (group): CloudRow => {
		const keys = Arr.headNonEmpty(group).keys
		const measured = Arr.flatMap(definition.metrics, (metric) =>
			Arr.map(
				Arr.filter(group, (point) => point.metric === metric.name),
				(point) => [metric.key, awsReading(metric.table, point)] as const,
			),
		)
		const attention = awsAttention(kind, Rec.fromEntries(measured))
		return {
			keys,
			row: {
				name: keys[0] ?? "",
				resourceType: kind,
				...(kind === "ecs" ? present("cluster", keys[1]) : undefined),
				...present("region", keys[identity]),
				...present("project", keys[Num.increment(identity)]),
				...Option.match(newest(group), {
					onNone: () => undefined,
					onSome: (lastSeen) => ({ lastSeen }),
				}),
				readings: Arr.map(measured, ([, reading]) => reading),
				...Option.match(Option.fromUndefinedOr(attention), {
					onNone: () => undefined,
					onSome: (attention) => ({ attention }),
				}),
			},
		}
	})
}

const windowParams = (orgId: OrgId, window: InfraWindow) => ({
	orgId,
	startTime: window.startTime,
	endTime: window.endTime,
})

/** A kind's rows, and whether the integration wrote anything at all, whatever `resource_type` kept. */
interface CloudFetch {
	readonly rows: ReadonlyArray<CloudRow>
	readonly reported: boolean
	/** Tabs (or `projects`) whose read came back at its row limit: more exists than was read. */
	readonly capped: ReadonlyArray<string>
}

/** The tabs of a fleet read that stopped at the limit the shared query sets. */
const cappedTabs = <Type extends ResourceType>(
	reads: ReadonlyArray<{ readonly tab: Type; readonly points: number; readonly limit: number }>,
): Array<Type> =>
	Arr.map(
		Arr.filter(reads, (read) => read.points >= read.limit),
		(read) => read.tab,
	)

/** The tabs with a metric in the window: one cheap read of the hourly metric catalog. */
const reportingTypes = <Type extends ResourceType>(
	types: ReadonlyArray<Type>,
	metricsOf: (type: Type) => ReadonlyArray<string>,
	reported: ReadonlyArray<{ readonly metric: string }>,
): ReadonlyArray<Type> =>
	Arr.filter(types, (type) =>
		Arr.some(metricsOf(type), (metric) => Arr.some(reported, (row) => row.metric === metric)),
	)

const fetchAws = (window: InfraWindow, only: ResourceType | undefined) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const params = windowParams(executor.orgId, window)
		const reported = yield* executor.compiledQuery(
			CH.compile(Integrations.awsInfraPresenceSQL(), params),
			{
				profile: "discovery",
				context: "mcpAwsInfraPresence",
			},
		)
		const reporting = reportingTypes(
			AWS_INFRA_KIND_IDS,
			(kind) => Arr.map(AWS_INFRA_KINDS[kind].metrics, (metric) => metric.name),
			reported,
		)
		const kinds = Arr.filter(reporting, (kind) => only === undefined || only === kind)
		// A cluster without the hourly rollup (migration 0066) reads raw points, as the page does.
		const read = (kind: AwsInfraKindId, tier: "hourly" | "raw") =>
			executor.compiledQuery(CH.compile(Integrations.awsInfraMetricsSQL(kind, tier), params), {
				profile: "aggregation",
				context: "mcpAwsInfraMetrics",
			})
		const perKind = yield* Effect.forEach(
			kinds,
			(kind) =>
				read(kind, "hourly").pipe(
					Effect.catchIf(isMissingAwsMetricsHourly, () =>
						Effect.gen(function* () {
							yield* Effect.logWarning(
								"aws_metrics_hourly is absent on this cluster; reading raw AWS metric points. Apply ClickHouse schema to restore the fast path.",
							).pipe(Effect.annotateLogs({ orgId: params.orgId }))
							yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
							return yield* read(kind, "raw")
						}),
					),
					Effect.map((points) => ({
						rows: awsRows(kind, points),
						tab: kind,
						points: points.length,
						limit: Num.multiply(AWS_INFRA_RESOURCE_LIMIT, AWS_INFRA_KINDS[kind].metrics.length),
					})),
				),
			{ concurrency: 3 },
		)
		return {
			rows: Arr.flatMap(perKind, (read) => read.rows),
			reported: reporting.length > 0,
			capped: cappedTabs(perKind),
		} satisfies CloudFetch
	})

interface GcpPoint {
	readonly keys: ReadonlyArray<string>
	readonly metric: string
	readonly label: string
	readonly total: number
	readonly samples: number
}

/** The row field each Google Cloud identity attribute after the name is shown under. */
const GCP_FIELDS = {
	"k8s.namespace.name": "namespace",
	"k8s.cluster.name": "cluster",
	"cloud.account.id": "project",
	"cloud.region": "region",
	"cloud.availability_zone": "region",
	"gcp.resource.labels.location": "region",
	"gcp.resource.labels.backend_target_name": "backend",
} as const satisfies Record<string, keyof InfraEntityRow>

/** A tab's metrics, once each: two Cloud Monitoring types can share a name (a direction apart). */
const curatedMetrics = (service: GcpInfraServiceId): ReadonlyArray<GcpMetric> =>
	Arr.dedupeWith(gcpInfraMetrics(service), (a: GcpMetric, b: GcpMetric) => a.name === b.name)

/** The percentile a list row shows of a metric stored as p50, p95 and p99. */
const LIST_QUANTILE = "0.95"
/** A list row shows a workload's first metrics; inspect_infra reads every one over time. */
const LIST_READINGS = 6

/**
 * One reading per metric: a counter's total over its label values, a percentile metric's p95, a
 * plain gauge's mean. A gauge split by a label (instances by state) has no single value: inspect.
 */
const gcpReadings = (service: GcpInfraServiceId, points: ReadonlyArray<GcpPoint>) => {
	return Arr.flatMap(curatedMetrics(service), (metric): ReadonlyArray<InfraReading> => {
		const own = Arr.filter(points, (point) => point.metric === metric.name)
		const unit = gcpUnit(metric.unit)
		const total = Arr.reduce(own, 0, (sum, point) => Num.sum(sum, point.total))
		const mean = (point: GcpPoint) =>
			point.samples > 0 ? Num.divideUnsafe(point.total, point.samples) : 0
		if (own.length === 0) return []
		switch (metric.kind) {
			case "sum":
				return [{ metric: metric.name, unit, value: total }]
			case "quantiles":
				return Arr.map(
					Arr.filter(own, (point) => point.label === LIST_QUANTILE),
					(point) => ({ metric: metric.name, unit, value: mean(point), quantile: LIST_QUANTILE }),
				)
			case "gauge":
				return own.length === 1
					? Arr.map(own, (point) => ({ metric: metric.name, unit, value: mean(point) }))
					: []
		}
	})
}

const gcpRows = (service: GcpInfraServiceId, points: ReadonlyArray<GcpPoint>): ReadonlyArray<CloudRow> =>
	Arr.map(Rec.values(Arr.groupBy(points, (point) => keyOf(point.keys))), (group): CloudRow => {
		const keys = Arr.headNonEmpty(group).keys
		// The first identity value is the name; the rest say where the workload runs.
		const placed = Rec.fromEntries(
			Arr.flatMap(GCP_INFRA_SERVICES[service].identity, ([, attribute], index) => {
				const value = keys[index] ?? ""
				return index === 0 || value === ""
					? []
					: Arr.map(
							Option.toArray(lookup(GCP_FIELDS, attribute)),
							(field) => [field, value] as const,
						)
			}),
		)
		return {
			keys,
			row: {
				name: keys[0] ?? "",
				resourceType: service,
				...placed,
				readings: Arr.take(gcpReadings(service, group), LIST_READINGS),
			},
		}
	})

const fetchGcp = (window: InfraWindow, only: ResourceType | undefined) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const params = windowParams(executor.orgId, window)
		const reported = yield* executor.compiledQuery(
			CH.compile(Integrations.gcpInfraPresenceSQL(), params),
			{
				profile: "discovery",
				context: "mcpGcpInfraPresence",
			},
		)
		const reporting = reportingTypes(
			GCP_INFRA_SERVICE_IDS,
			(service) => Arr.map(gcpInfraMetrics(service), (metric) => metric.name),
			reported,
		)
		const services = Arr.filter(reporting, (service) => only === undefined || only === service)
		// A cluster without the hourly rollup (migration 0090) reads raw points, as the page does.
		const read = (service: GcpInfraServiceId, tier: "hourly" | "raw") =>
			executor.compiledQuery(CH.compile(Integrations.gcpInfraMetricsSQL(service, tier), params), {
				profile: "aggregation",
				context: "mcpGcpInfraMetrics",
			})
		const perService = yield* Effect.forEach(
			services,
			(service) =>
				read(service, "hourly").pipe(
					Effect.catchIf(isMissingGcpMetricsHourly, () =>
						Effect.gen(function* () {
							yield* Effect.logWarning(
								"gcp_metrics_hourly is absent on this cluster; reading raw Google Cloud metric points. Apply ClickHouse schema to restore the fast path.",
							).pipe(Effect.annotateLogs({ orgId: params.orgId }))
							yield* Effect.annotateCurrentSpan("query.rollup.fallback", true)
							return yield* read(service, "raw")
						}),
					),
					Effect.map((points) => ({
						rows: gcpRows(service, points),
						tab: service,
						points: points.length,
						limit: GCP_INFRA_ROW_LIMIT,
					})),
				),
			{ concurrency: 3 },
		)
		return {
			rows: Arr.flatMap(perService, (read) => read.rows),
			reported: reporting.length > 0,
			capped: cappedTabs(perService),
		} satisfies CloudFetch
	})

const ratio = (part: number, whole: number): number | undefined =>
	whole > 0 ? Num.divideUnsafe(part, whole) : undefined

/** Gauges, CPU and the logs summary are three reads; a project may be in any of them. */
const supabaseRow = (
	projectRef: string,
	gauges: Option.Option<Integrations.SupabaseProjectGaugesOutput>,
	cpu: Option.Option<Integrations.SupabaseProjectCpuOutput>,
	logs: Option.Option<Integrations.SupabaseLogsProjectSummaryOutput>,
): CloudRow => {
	// Metrics can stop while logs keep arriving, and the other way round: the later of the two.
	const lastSeen = newest([...Option.toArray(gauges), ...Option.toArray(logs)])
	const peaks = [
		...Arr.map(Option.toArray(cpu), (row) => row.cpuMax),
		...Arr.flatMap(Option.toArray(gauges), (row) => [row.memoryMax, row.diskUsedMax]),
	]
	return {
		keys: [projectRef],
		row: {
			name: projectRef,
			...Option.match(lastSeen, { onNone: () => undefined, onSome: (at) => ({ lastSeen: at }) }),
			...Option.match(cpu, {
				onNone: () => undefined,
				onSome: (row) => ({ cpu: row.cpuAvg, cpuPeak: row.cpuMax }),
			}),
			...Option.match(gauges, {
				onNone: () => undefined,
				onSome: (row) => ({
					// A size with no usage sample beside it reads 0 used: unknown, never 0% in use.
					...(row.memoryTotal > 0 && row.memoryMax > 0
						? { memory: row.memoryAvg, memoryPeak: row.memoryMax }
						: undefined),
					...(row.diskSize > 0 && row.diskUsedMax > 0 ? { disk: row.diskUsedMax } : undefined),
					connections: row.connectionsAvg,
					connectionsPeak: row.connectionsMax,
				}),
			}),
			...Option.match(logs, {
				onNone: () => undefined,
				onSome: (row) => ({
					requests: row.requests,
					errors: row.errors5xx,
					errorRate: ratio(row.errors5xx, row.requests) ?? 0,
					errorLogs: row.issueCount,
				}),
			}),
			saturation: Num.ReducerMax.combineAll([0, ...peaks]),
		},
	}
}

const fetchSupabase = (window: InfraWindow) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		const params = windowParams(executor.orgId, window)
		const run = <Row>(query: CH.CompiledQueryInput<Row>, context: string) =>
			executor.compiledQuery(query, { profile: "aggregation", context })
		const [gauges, cpu, logs] = yield* Effect.all(
			[
				run(CH.compile(Integrations.supabaseProjectGaugesSQL(), params), "mcpSupabaseGauges"),
				run(CH.compile(Integrations.supabaseProjectCpuSQL(), params), "mcpSupabaseCpu"),
				run(CH.compile(Integrations.supabaseLogsProjectsSummarySQL(), params), "mcpSupabaseLogs"),
			],
			{ concurrency: 3 },
		)
		const refs = Arr.dedupe([
			...Arr.map(gauges, (row) => row.projectRef),
			...Arr.map(cpu, (row) => row.projectRef),
			...Arr.map(logs, (row) => row.projectRef),
		])
		const rows = Arr.map(
			Arr.filter(refs, (ref) => ref !== ""),
			(ref) =>
				supabaseRow(
					ref,
					Arr.findFirst(gauges, (row) => row.projectRef === ref),
					Arr.findFirst(cpu, (row) => row.projectRef === ref),
					Arr.findFirst(logs, (row) => row.projectRef === ref),
				),
		)
		// Each read stops at the same number of projects: one at it may have left a project out.
		const atLimit = Arr.some(
			[gauges.length, cpu.length, logs.length],
			(count) => count >= Integrations.SUPABASE_PROJECT_LIMIT,
		)
		return {
			rows,
			reported: rows.length > 0,
			capped: atLimit ? ["projects"] : [],
		} satisfies CloudFetch
	})

const fetchCloud = (kind: CloudKind, window: InfraWindow, only: ResourceType | undefined) => {
	switch (kind) {
		case "aws_resources":
			return fetchAws(window, only)
		case "gcp_workloads":
			return fetchGcp(window, only)
		case "supabase_projects":
			return fetchSupabase(window)
	}
}

/** What tells one resource from another with the same name; each applies where the row carries it. */
export interface CloudScope {
	readonly resourceType?: ResourceType | undefined
	readonly region?: string | undefined
	readonly project?: string | undefined
	readonly cluster?: string | undefined
	readonly namespace?: string | undefined
	readonly backend?: string | undefined
}

const inScope =
	(scope: CloudScope) =>
	({ row }: CloudRow): boolean =>
		(scope.resourceType === undefined || row.resourceType === scope.resourceType) &&
		(scope.region === undefined || row.region === scope.region) &&
		(scope.project === undefined || row.project === scope.project) &&
		(scope.cluster === undefined || row.cluster === scope.cluster) &&
		(scope.namespace === undefined || row.namespace === scope.namespace) &&
		(scope.backend === undefined || row.backend === scope.backend)

const ATTENTION_RANK = { crit: 0, warn: 1, idle: 2 } satisfies Record<string, number>
const attentionRank = (row: InfraEntityRow): number =>
	Option.getOrElse(
		Option.flatMap(Option.fromNullishOr(row.attention), (attention) =>
			lookup(ATTENTION_RANK, Str.slice(0, 4)(attention)),
		),
		() => 3,
	)

/** `hot`: the page flags it (warn or crit); `at_limit`: crit. Only AWS rows are judged. */
const matchesAttention = (status: InfraFilters["status"]) => (row: InfraEntityRow) => {
	switch (status) {
		case undefined:
			return true
		case "hot":
			return attentionRank(row) <= 1
		case "at_limit":
			return attentionRank(row) === 0
		case "no_limits":
			return false
	}
}

/** The pages' order: what needs a look first, then by tab and name. */
const byAttention = (rows: ReadonlyArray<InfraEntityRow>): Array<InfraEntityRow> =>
	[...rows].sort((a, b) => {
		const rank = Num.subtract(attentionRank(a), attentionRank(b))
		const type = Str.localeCompare(b.resourceType ?? "")(a.resourceType ?? "")
		return rank !== 0 ? rank : type !== 0 ? type : Str.localeCompare(b.name)(a.name)
	})

const matchesSearch = (search: string | undefined) => (row: InfraEntityRow) =>
	search === undefined || Str.includes(Str.toLowerCase(search))(Str.toLowerCase(row.name))

const resourceTypeOf = (value: string | undefined): ResourceType | undefined =>
	Option.getOrUndefined(Arr.findFirst(RESOURCE_TYPES, (type) => type === value))

/**
 * One page of a cloud kind, and whether the integration wrote anything at all, whatever the filters
 * kept. An org without the integration reads nothing and gets an empty section.
 */
export const listCloudKind = (kind: CloudKind, options: ListProviderOptions) =>
	Effect.gen(function* () {
		const { filters, sort } = options
		const only = resourceTypeOf(filters.resourceType)
		const fetched = yield* fetchCloud(kind, options.window, only)
		const scoped = Arr.filter(
			Arr.map(
				Arr.filter(
					fetched.rows,
					inScope({
						resourceType: only,
						region: filters.region,
						project: filters.project,
						cluster: filters.cluster,
						namespace: filters.namespace,
					}),
				),
				({ row }) => row,
			),
			matchesSearch(filters.search),
		)
		const judged = kind === "supabase_projects" ? matchesStatus : matchesAttention
		const filtered = Arr.filter(scoped, judged(filters.status))
		const sorted =
			kind === "supabase_projects" || sort === "name" || sort === "last_seen"
				? sortRows(filtered, sort)
				: byAttention(filtered)
		const section = {
			kind,
			// Before the status filter, so "1 of 3 match status" reads against the fleet.
			summary: {
				total: scoped.length,
				// So a cut AWS list says how many of the rows its page flags were left out.
				...(kind === "aws_resources"
					? { flagged: Arr.filter(scoped, (row) => attentionRank(row) <= 1).length }
					: undefined),
			},
			rows: sorted.slice(0, options.limit),
			truncated: sorted.length > options.limit,
			...(fetched.capped.length > 0 ? { fleetCapped: fetched.capped } : undefined),
		} satisfies InfraKindSection
		return { section, reported: fetched.reported }
	})

export interface CloudInspectTarget extends CloudScope {
	readonly kind: CloudEntityKind
	readonly name: string
}

const NOT_FOUND: ProviderInspectResult = { found: false, series: [] }
const NOT_FOUND_IN_CAPPED_FLEET: ProviderInspectResult = { ...NOT_FOUND, fleetCapped: true }

const LIST_KIND = {
	aws_resource: "aws_resources",
	gcp_workload: "gcp_workloads",
	supabase_project: "supabase_projects",
} as const satisfies Record<CloudEntityKind, CloudKind>

const whereOf = (row: InfraEntityRow): string =>
	Arr.join(
		Arr.filter(
			[row.resourceType, row.cluster, row.namespace, row.backend, row.region, row.project],
			(part) => part !== undefined,
		),
		" / ",
	)

/** Several resources share the name: the first is shown, and the rest are named so one can be picked. */
const sharedName = (matches: ReadonlyArray<CloudRow>): Record<string, string> =>
	matches.length < 2
		? {}
		: {
				"Same name": `${matches.length} resources share this name (${Arr.join(
					Arr.map(matches, ({ row }) => whereOf(row)),
					"; ",
				)}); pass resource_type, region, project, cluster, namespace or backend to pick one`,
			}

/** A counter reads per bucket as its total; a gauge or percentile as the mean of the bucket's points. */
const bucketValue = (sum: boolean, row: { readonly total: number; readonly samples: number }): number =>
	sum ? row.total : row.samples > 0 ? Num.divideUnsafe(row.total, row.samples) : 0

/** A workload can report dozens of label values; the busiest of each metric are enough to read. */
const GROUPS_PER_METRIC = 4
const MAX_SERIES = 24

interface GcpBucket {
	readonly bucket: DateTime.Utc
	readonly metric: string
	readonly label: string
	readonly total: number
	readonly samples: number
}

interface RankedSeries {
	readonly stats: InfraSeriesStats
	readonly metric: number
	readonly rank: number
}
const byMetric = Order.mapInput(Order.Number, (series: RankedSeries) => series.metric)
const byRank = Order.mapInput(Order.Number, (series: RankedSeries) => series.rank)

/**
 * A workload's series, and how many label values were left out. Every metric keeps its busiest
 * label value before any metric gets a second, so the cap never drops a whole metric.
 */
export const gcpSeries = (
	service: GcpInfraServiceId,
	points: ReadonlyArray<GcpBucket>,
): { readonly series: ReadonlyArray<InfraSeriesStats>; readonly omitted: number } => {
	const volume = (rows: ReadonlyArray<GcpBucket>) =>
		Arr.reduce(rows, 0, (sum, row) => Num.sum(sum, row.total))
	const perMetric = Arr.map(curatedMetrics(service), (metric, index) => {
		const byLabel = Rec.toEntries(
			Arr.groupBy(
				Arr.filter(points, (point) => point.metric === metric.name),
				(point) => point.label,
			),
		)
		const busiest = [...byLabel].sort(([, a], [, b]) => Num.subtract(volume(b), volume(a)))
		const sum = metric.kind === "sum"
		const ranked = Arr.flatMap(busiest, ([label, rows], rank) =>
			Arr.map(
				seriesStats(
					{
						label: sum ? `${metric.name} per bucket` : metric.name,
						unit: gcpUnit(metric.unit),
					},
					Arr.map(rows, (row) => ({ bucket: row.bucket, value: bucketValue(sum, row) })),
					label === ""
						? undefined
						: metric.kind === "quantiles"
							? `p${Num.round(Num.multiply(Number(label), 100), 0)}`
							: label,
				),
				(stats): RankedSeries => ({ stats, metric: index, rank }),
			),
		)
		return { groups: byLabel.length, ranked: Arr.take(ranked, GROUPS_PER_METRIC) }
	})
	const kept = Arr.take(
		Arr.sort(
			Arr.flatMap(perMetric, (metric) => metric.ranked),
			Order.combine(byRank, byMetric),
		),
		MAX_SERIES,
	)
	const groups = Arr.reduce(perMetric, 0, (total, metric) => Num.sum(total, metric.groups))
	return {
		series: Arr.map(Arr.sort(kept, Order.combine(byMetric, byRank)), (series) => series.stats),
		omitted: Num.subtract(groups, kept.length),
	}
}

const rowSeries = <Row extends { readonly bucket: DateTime.Utc }>(
	label: string,
	unit: InfraSeriesUnit,
	rows: ReadonlyArray<Row>,
	value: (row: Row) => number | null | undefined,
) =>
	seriesStats(
		{ label, unit },
		Arr.flatMap(rows, (row) => {
			const v = value(row)
			return v === null || v === undefined ? [] : [{ bucket: row.bucket, value: v }]
		}),
	)

/** One cloud resource over the window: the page's per-resource read, one series per metric. */
export const inspectCloud = (target: CloudInspectTarget, window: InfraWindow) =>
	Effect.gen(function* () {
		const executor = yield* WarehouseExecutor
		// The stream, the poller and the scrape each store one point a minute.
		const params = {
			...windowParams(executor.orgId, window),
			bucketSeconds: Num.ReducerMax.combine(60, bucketSecondsFor(window)),
		}
		const run = <Row>(query: CH.CompiledQueryInput<Row>, context: string) =>
			executor.compiledQuery(query, { profile: "aggregation", context })
		const fetched = yield* fetchCloud(LIST_KIND[target.kind], window, target.resourceType)
		const matches = Arr.filter(
			fetched.rows,
			(found) => found.row.name === target.name && inScope(target)(found),
		)
		const first = Arr.head(matches)
		// A fleet past the read's row limit may hold the name in the part that was not read.
		if (Option.isNone(first)) {
			return fetched.capped.length > 0 ? NOT_FOUND_IN_CAPPED_FLEET : NOT_FOUND
		}
		const { row, keys } = first.value
		const found = { found: true, entity: row, details: sharedName(matches) } as const
		switch (target.kind) {
			case "aws_resource": {
				const kind = Arr.findFirst(AWS_INFRA_KIND_IDS, (id) => id === row.resourceType)
				if (Option.isNone(kind)) return NOT_FOUND
				const points = yield* run(
					CH.compile(Integrations.awsInfraTimeseriesSQL(kind.value, keys), params),
					"mcpAwsInfraTimeseries",
				)
				return {
					...found,
					series: Arr.flatMap(AWS_INFRA_KINDS[kind.value].metrics, (metric) => {
						const { unit, scale } = awsUnit(metric.name)
						const sum = metric.table === "sum"
						return seriesStats(
							{ label: sum ? `${metric.name} per bucket` : metric.name, unit },
							Arr.map(
								Arr.filter(points, (point) => point.metric === metric.name),
								(point) => ({
									bucket: point.bucket,
									value: Num.multiply(bucketValue(sum, point), scale),
								}),
							),
						)
					}),
				} satisfies ProviderInspectResult
			}
			case "gcp_workload": {
				const service = Arr.findFirst(GCP_INFRA_SERVICE_IDS, (id) => id === row.resourceType)
				if (Option.isNone(service)) return NOT_FOUND
				const points = yield* run(
					// One workload is a narrow raw read, and the tool's buckets are rarely whole hours.
					CH.compile(Integrations.gcpInfraTimeseriesSQL(service.value, keys, "raw"), params),
					"mcpGcpInfraTimeseries",
				)
				const { series, omitted } = gcpSeries(service.value, points)
				return {
					...found,
					series,
					...(omitted > 0 ? { seriesOmitted: omitted } : undefined),
				} satisfies ProviderInspectResult
			}
			case "supabase_project": {
				const project = { ...params, projectRef: target.name }
				const [gauges, rates] = yield* Effect.all(
					[
						run(
							CH.compile(Integrations.supabaseProjectGaugeSeriesSQL(), project),
							"mcpSupabaseGaugeSeries",
						),
						run(
							CH.compile(Integrations.supabaseProjectRateSeriesSQL(), project),
							"mcpSupabaseRateSeries",
						),
					],
					{ concurrency: 2 },
				)
				return {
					...found,
					series: [
						...rowSeries("CPU busy", "fraction", rates, (r) => r.cpu),
						...rowSeries("memory used (peak)", "fraction", gauges, (r) =>
							r.memoryTotal > 0 && r.memoryMax > 0 ? r.memoryMax : undefined,
						),
						...rowSeries("data volume used", "fraction", gauges, (r) =>
							r.diskSize > 0 && r.diskUsed > 0 ? r.diskUsed : undefined,
						),
						...rowSeries("database size", "bytes", gauges, (r) => r.dbSize),
						...rowSeries("Postgres connections (peak)", "count", gauges, (r) => r.connectionsMax),
						...rowSeries("pooler clients", "count", gauges, (r) => r.poolerClients),
						...rowSeries("cache hit ratio", "fraction", rates, (r) => r.cacheHitRatio),
					],
				} satisfies ProviderInspectResult
			}
		}
	}).pipe(Effect.map((result): ProviderInspectResult => result))
