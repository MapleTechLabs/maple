/**
 * Fixture world for the cloud infra kinds: AWS resources, Google Cloud workloads and Supabase
 * projects, answered by the aliases their page queries select. One RDS database runs hot and shares
 * its name with one in another region, one Lambda function fails 4% of its invocations, one Cloud
 * Run service serves 5xx, and one Supabase project's data volume is nearly full.
 */
import { parseWarehouseDateTime } from "@maple/query-engine"
import { AWS_INFRA_KINDS, AWS_INFRA_RESOURCE_LIMIT } from "@maple/domain/aws-infra"
import * as Integrations from "@maple/query-engine-integrations"
import type { FixtureRule } from "./fake-warehouse"
import { Array as Arr, DateTime, Number as Num, String as Str } from "effect"

export const CLOUD_WORLD = {
	hotDatabase: "orders-db",
	hotDatabaseRegion: "eu-west-1",
	idleDatabase: "reports-db",
	failingFunction: "resize-images",
	ecsService: "api",
	ecsCluster: "shop-cluster",
	account: "111122223333",
	cloudRunService: "checkout",
	gcpProject: "acme-prod",
	gcpRegion: "europe-west1",
	supabaseProject: "abcdefghijklmnopqrst",
	logsOnlyProject: "zyxwvutsrqponmlkjihg",
} as const

const BUCKETS = 12
const LAST_SEEN = "2026-10-01 11:59:00"

const flat = (sql: string) => Str.replace(/\s+/g, " ")(sql)
const has = (sql: string, text: string) => Str.includes(text)(flat(sql))

/** The earliest timestamp a query names: its window start, wherever the end is written first. */
const windowStart = (sql: string): number => {
	const stamps = Arr.map(
		Arr.fromIterable(Str.matchAll(/'(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)'/g)(sql)),
		(match) => parseWarehouseDateTime(match[1] ?? ""),
	)
	return stamps.length === 0
		? parseWarehouseDateTime("2026-10-01 06:00:00")
		: Num.ReducerMin.combineAll(stamps)
}
const wire = (ms: number) =>
	Str.replace("T", " ")(Str.slice(0, 19)(DateTime.formatIso(DateTime.makeUnsafe(ms))))
/** Bucket starts across a six hour window, with `t` in 0..1 for curves. */
const buckets = (sql: string) =>
	Arr.makeBy(BUCKETS, (i) => ({
		bucket: wire(Num.sum(windowStart(sql), Num.multiply(i, 1_800_000))),
		t: Num.divideUnsafe(i, BUCKETS),
	}))

const awsPoint = (keys: ReadonlyArray<string>, metric: string, mean: number, peak: number) => ({
	keys,
	metric,
	total: Num.multiply(mean, 360),
	samples: 360,
	peak,
	lastSeen: LAST_SEEN,
})
const awsSum = (keys: ReadonlyArray<string>, metric: string, total: number) => ({
	keys,
	metric,
	total,
	samples: 360,
	peak: Num.divideUnsafe(total, 100),
	lastSeen: LAST_SEEN,
})

const rds = (name: string, region: string, cpu: number, cpuPeak: number) => {
	const keys = [name, region, CLOUD_WORLD.account]
	return [
		awsPoint(keys, "aws.rds.cpu_utilization", cpu, cpuPeak),
		awsPoint(keys, "aws.rds.database_connections", 42, 88),
		awsPoint(
			keys,
			"aws.rds.free_storage_space",
			Num.multiply(40, 1024 ** 3),
			Num.multiply(41, 1024 ** 3),
		),
	]
}

const RDS_ROWS = [
	...rds(CLOUD_WORLD.hotDatabase, CLOUD_WORLD.hotDatabaseRegion, 92, 97),
	...rds(CLOUD_WORLD.hotDatabase, "us-east-1", 40, 55),
	...rds(CLOUD_WORLD.idleDatabase, CLOUD_WORLD.hotDatabaseRegion, 1, 2),
]

const ECS_KEYS = [CLOUD_WORLD.ecsService, CLOUD_WORLD.ecsCluster, "eu-west-1", CLOUD_WORLD.account]
const ECS_ROWS = [
	awsPoint(ECS_KEYS, "aws.ecs.cpu_utilization", 50, 62),
	awsPoint(ECS_KEYS, "aws.ecs.memory_utilization", 55, 60),
]

const LAMBDA_KEYS = [CLOUD_WORLD.failingFunction, "eu-west-1", CLOUD_WORLD.account]
const LAMBDA_ROWS = [
	awsSum(LAMBDA_KEYS, "aws.lambda.invocations.sum", 10_000),
	awsSum(LAMBDA_KEYS, "aws.lambda.errors.sum", 400),
	awsPoint(LAMBDA_KEYS, "aws.lambda.duration", 120, 900),
]

const CLOUD_RUN_KEYS = [CLOUD_WORLD.cloudRunService, CLOUD_WORLD.gcpProject, CLOUD_WORLD.gcpRegion]
const gcpPoint = (metric: string, label: string, total: number) => ({
	keys: CLOUD_RUN_KEYS,
	metric,
	label,
	total,
	samples: 360,
})
const CLOUD_RUN_ROWS = [
	gcpPoint("gcp.cloud_run.requests", "2xx", 90_000),
	gcpPoint("gcp.cloud_run.requests", "5xx", 1_200),
	gcpPoint("gcp.cloud_run.request.duration", "0.5", 36),
	gcpPoint("gcp.cloud_run.request.duration", "0.95", 288),
	gcpPoint("gcp.cloud_run.container.instance.count", "active", 1_080),
	gcpPoint("gcp.cloud_run.container.instance.count", "idle", 360),
	gcpPoint("gcp.cloud_run.container.cpu.utilization", "0.95", 252),
]

const isCatalog = (sql: string) => has(sql, "FROM metric_catalog")

/** The AWS page's reads: the catalog probe, one fleet read per reporting tab, one resource's series. */
export const awsFixtureRules = (): FixtureRule[] => [
	{
		match: (sql) => isCatalog(sql) && has(sql, "'aws.rds.cpu_utilization'"),
		rows: [
			{ metric: "aws.rds.cpu_utilization" },
			{ metric: "aws.lambda.invocations.sum" },
			{ metric: "aws.ecs.cpu_utilization" },
		],
	},
	{
		match: (sql) => has(sql, " AS peak") && has(sql, "aws.dimension.db_instance_identifier"),
		rows: RDS_ROWS,
	},
	{
		match: (sql) => has(sql, " AS peak") && has(sql, "aws.dimension.function_name"),
		rows: LAMBDA_ROWS,
	},
	{
		match: (sql) => has(sql, " AS peak") && has(sql, "aws.dimension.cluster_name"),
		rows: ECS_ROWS,
	},
	{
		// The hot database's series, only when the read names it, its region and its account.
		match: (sql) =>
			has(sql, " AS bucket") &&
			has(sql, `['aws.dimension.db_instance_identifier'] = '${CLOUD_WORLD.hotDatabase}'`) &&
			has(sql, `['cloud.account.id'] = '${CLOUD_WORLD.account}'`),
		rows: (sql) =>
			Arr.map(buckets(sql), ({ bucket, t }) => ({
				bucket,
				metric: "aws.rds.cpu_utilization",
				total: Num.multiply(has(sql, "'us-east-1'") ? 40 : Num.sum(60, Num.multiply(t, 40)), 30),
				samples: 30,
			})),
	},
]

/** An SQS fleet one queue past what the fleet read returns: the rows stop at the read's limit. */
export const awsCappedSqsRules = (): FixtureRule[] => [
	{
		match: (sql) => isCatalog(sql) && has(sql, "'aws.rds.cpu_utilization'"),
		rows: Arr.map(AWS_INFRA_KINDS.sqs.metrics, (metric) => ({ metric: metric.name })),
	},
	{
		match: (sql) => has(sql, " AS peak") && has(sql, "aws.dimension.queue_name"),
		rows: Arr.flatMap(
			Arr.makeBy(AWS_INFRA_RESOURCE_LIMIT, (i) => `queue-${i}`),
			(queue) =>
				Arr.map(AWS_INFRA_KINDS.sqs.metrics, (metric) =>
					awsPoint([queue, "eu-west-1", CLOUD_WORLD.account], metric.name, 3, 9),
				),
		),
	},
]

export const gcpFixtureRules = (): FixtureRule[] => [
	{
		match: (sql) => isCatalog(sql) && has(sql, "'gcp.cloud_run.requests'"),
		rows: [{ metric: "gcp.cloud_run.requests" }],
	},
	{
		match: (sql) => has(sql, "points.keys AS keys") && has(sql, "'gcp.cloud_run.requests'"),
		rows: CLOUD_RUN_ROWS,
	},
	{
		// One workload's series, only when the read names its service, project and region.
		match: (sql) =>
			has(sql, " AS bucket") &&
			has(sql, "'gcp.cloud_run.requests'") &&
			has(sql, `['service.name'] = '${CLOUD_WORLD.cloudRunService}'`) &&
			has(sql, `['cloud.account.id'] = '${CLOUD_WORLD.gcpProject}'`) &&
			has(sql, `['cloud.region'] = '${CLOUD_WORLD.gcpRegion}'`),
		rows: (sql) =>
			Arr.flatMap(buckets(sql), ({ bucket, t }) => [
				{ bucket, metric: "gcp.cloud_run.requests", label: "2xx", total: 7_500, samples: 30 },
				{
					bucket,
					metric: "gcp.cloud_run.requests",
					label: "5xx",
					total: Num.multiply(200, t),
					samples: 30,
				},
				{
					bucket,
					metric: "gcp.cloud_run.request.duration",
					label: "0.95",
					total: Num.multiply(Num.sum(0.4, t), 30),
					samples: 30,
				},
			]),
	},
]

/**
 * A Supabase fleet at the read's project limit. Its first project stopped sending metrics an hour
 * before its last log, and its memory total arrived with no usage sample beside it.
 */
export const supabaseCappedRules = (): FixtureRule[] => [
	{
		match: (sql) => has(sql, "SELECT points.projectRef AS projectRef") && has(sql, " AS memoryAvg"),
		rows: [
			{
				projectRef: "proj-0000",
				memoryAvg: 0,
				memoryMax: 0,
				memoryTotal: Num.multiply(8, 1024 ** 3),
				diskUsedMax: 0.4,
				diskSize: Num.multiply(8, 1024 ** 3),
				dbSize: 1024 ** 3,
				connectionsAvg: 4,
				connectionsMax: 9,
				maxConnections: 100,
				lastSeen: "2026-07-01 10:00:00",
			},
		],
	},
	{
		match: (sql) => has(sql, " AS issueCount"),
		rows: Arr.makeBy(Integrations.SUPABASE_PROJECT_LIMIT, (i) => ({
			projectRef: `proj-${Str.padStart(4, "0")(String(i))}`,
			requests: 10,
			requestsPerMinute: 0.1,
			errors5xx: 0,
			issueCount: 0,
			lastSeen: "2026-07-01 10:59:00",
		})),
	},
]

export const supabaseFixtureRules = (): FixtureRule[] => [
	{
		match: (sql) => has(sql, "SELECT points.projectRef AS projectRef") && has(sql, " AS memoryAvg"),
		rows: [
			{
				projectRef: CLOUD_WORLD.supabaseProject,
				memoryAvg: 0.62,
				memoryMax: 0.71,
				memoryTotal: Num.multiply(8, 1024 ** 3),
				diskUsedMax: 0.93,
				diskSize: Num.multiply(8, 1024 ** 3),
				dbSize: Num.multiply(6, 1024 ** 3),
				connectionsAvg: 42,
				connectionsMax: 88,
				maxConnections: 100,
				lastSeen: LAST_SEEN,
			},
		],
	},
	{
		match: (sql) => has(sql, " AS cpuAvg"),
		rows: [{ projectRef: CLOUD_WORLD.supabaseProject, cpuAvg: 0.35, cpuMax: 0.64 }],
	},
	{
		match: (sql) => has(sql, " AS issueCount"),
		rows: [
			{
				projectRef: CLOUD_WORLD.supabaseProject,
				requests: 52_000,
				requestsPerMinute: 144,
				errors5xx: 260,
				issueCount: 31,
				lastSeen: LAST_SEEN,
			},
			{
				projectRef: CLOUD_WORLD.logsOnlyProject,
				requests: 900,
				requestsPerMinute: 2.5,
				errors5xx: 0,
				issueCount: 2,
				lastSeen: LAST_SEEN,
			},
		],
	},
	{
		match: (sql) =>
			has(sql, "points.t, INTERVAL") &&
			has(sql, " AS memoryAvg") &&
			has(sql, `'${CLOUD_WORLD.supabaseProject}'`),
		rows: (sql) =>
			Arr.map(buckets(sql), ({ bucket, t }) => ({
				bucket,
				memoryAvg: 0.6,
				memoryMax: Num.sum(0.62, Num.multiply(t, 0.09)),
				memoryTotal: Num.multiply(8, 1024 ** 3),
				diskUsed: Num.sum(0.8, Num.multiply(t, 0.13)),
				diskSize: Num.multiply(8, 1024 ** 3),
				dbSize: Num.multiply(6, 1024 ** 3),
				connectionsAvg: 42,
				connectionsMax: Num.sum(60, Num.multiply(t, 28)),
				maxConnections: 100,
				poolerClients: 12,
				authUsers: 0,
				authSamples: 0,
				postgrestPoolMax: 10,
				postgrestPoolInUse: 3,
				postgrestPoolWaiting: 0,
			})),
	},
	{
		match: (sql) => has(sql, " AS cacheHitRatio") && has(sql, `'${CLOUD_WORLD.supabaseProject}'`),
		rows: (sql) =>
			Arr.map(buckets(sql), ({ bucket, t }) => ({
				bucket,
				cpu: Num.sum(0.2, Num.multiply(t, 0.4)),
				commitsPerSecond: 12,
				rollbacksPerSecond: 0,
				cacheHitRatio: 0.99,
				networkRxPerSecond: 1_000,
				networkTxPerSecond: 2_000,
				diskReadPerSecond: 0,
				diskWritePerSecond: 4_096,
			})),
	},
]
