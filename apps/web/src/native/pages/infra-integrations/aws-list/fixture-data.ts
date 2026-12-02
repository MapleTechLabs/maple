/** The AWS list's fixture rows and states, shared by its baselines, parity, story tests and lab. */
import { OrgId } from "@maple/domain"
import { AwsMetricStream } from "@maple/domain/aws"
import { Timestamp, type V2AwsConnection, type V2AwsIntegration } from "@maple/domain/http/v2"
import { AwsAccountId, AwsConnectionId } from "@maple/primitives"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Schema } from "effect"
import type { FleetRead, SparkRead } from "../../../../page/infra-integrations/aws/data"
import type { TracedService } from "../../../../page/infra-integrations/kit/traced"
import type { InfraAwsSearch } from "../../../../route/search"

export type AwsSearch = typeof InfraAwsSearch.Type

export const orgId = Schema.decodeSync(OrgId)("org_acme")
export const NOW = Date.UTC(2026, 9, 23, 12)

export type Answer<A> = { readonly ok: A } | { readonly failed: LoadFailure }

export const FAILURE: LoadFailure = toLoadFailure(new Error("warehouse unavailable"))

const ACCOUNT = "123456789012"
const at = Schema.decodeSync(Timestamp)

export const STREAM = Schema.decodeSync(AwsMetricStream)({
	regions: ["us-east-1", "eu-central-1"],
	namespaces: ["AWS/ECS"],
})

export const connection = (
	metricStream: V2AwsConnection["metric_stream"],
	overrides: Partial<V2AwsConnection> = {},
): V2AwsConnection => ({
	id: Schema.decodeSync(AwsConnectionId)("018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"),
	object: "aws_connection",
	account_id: Schema.decodeSync(AwsAccountId)(ACCOUNT),
	role_arn: "arn:aws:iam::123456789012:role/MapleIntegration-018f2b3c4d5e4f708192a3b4",
	oidc_issuer: "https://api.maple.dev/oidc/aws",
	oidc_subject: "aws-connection:018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8",
	modules: [],
	granted_modules: [],
	template_version: 2,
	setup_outdated: false,
	verified_at: at("2026-10-23T10:00:00.000Z"),
	last_checked_at: null,
	last_check_error: null,
	metric_stream: metricStream,
	metric_stream_changed_at: null,
	metrics_last_received_at: null,
	metrics_last_error: null,
	created_at: at("2026-10-23T10:00:00.000Z"),
	...overrides,
})

export const status = (connections: ReadonlyArray<V2AwsConnection>, available = true): V2AwsIntegration => ({
	object: "aws_integration",
	available,
	modules: [],
	connections,
})

const point = (keys: ReadonlyArray<string>, metric: string, total: number, peak = total) => ({
	keys,
	metric,
	total,
	samples: 1,
	peak,
	lastSeen: "2026-10-23T12:00:00.000Z",
})

const ecsKeys = (name: string, region = "us-east-1") => [name, "prod", region, ACCOUNT]
const keysOf = (name: string, region = "us-east-1") => [name, region, ACCOUNT]

export const FLEET: ReadonlyArray<FleetRead> = [
	{
		kind: "ecs",
		failed: false,
		points: [
			point(ecsKeys("payments-api"), "aws.ecs.cpu_utilization", 40),
			point(ecsKeys("payments-api"), "aws.ecs.memory_utilization", 55),
			point(ecsKeys("worker-billing", "eu-central-1"), "aws.ecs.cpu_utilization", 92),
			point(ecsKeys("cron-reports"), "aws.ecs.cpu_utilization", 1),
		],
	},
	{
		kind: "ec2",
		failed: false,
		points: [
			point(keysOf("i-0abc123"), "aws.ec2.cpu_utilization", 22),
			point(keysOf("i-0abc123"), "aws.ec2.network_in", 1_200_000),
			point(keysOf("i-0abc123"), "aws.ec2.network_out", 800_000),
			point(keysOf("i-0abc123"), "aws.ec2.status_check_failed", 0),
			point(keysOf("i-0def456"), "aws.ec2.status_check_failed", 1),
		],
	},
	{
		kind: "loadBalancers",
		failed: false,
		points: [
			point(keysOf("app/prod-alb/50dc6c495c0c9188"), "aws.application_elb.request_count", 36_000),
			point(
				keysOf("app/prod-alb/50dc6c495c0c9188"),
				"aws.application_elb.http_code_target_5xx_count",
				720,
			),
			point(keysOf("app/prod-alb/50dc6c495c0c9188"), "aws.application_elb.target_response_time", 0.12),
		],
	},
	{
		kind: "rds",
		failed: false,
		points: [
			point(keysOf("orders-db"), "aws.rds.cpu_utilization", 35),
			point(keysOf("orders-db"), "aws.rds.database_connections", 40, 64),
			point(keysOf("orders-db"), "aws.rds.free_storage_space", 50_000_000_000),
		],
	},
	{
		kind: "lambda",
		failed: false,
		points: [
			point(keysOf("payments-api"), "aws.lambda.invocations", 12_000),
			point(keysOf("payments-api"), "aws.lambda.errors", 12),
			point(keysOf("thumbnailer"), "aws.lambda.invocations", 600),
			point(keysOf("thumbnailer"), "aws.lambda.throttles", 3),
			point(keysOf("thumbnailer"), "aws.lambda.duration", 840),
		],
	},
	{
		kind: "sqs",
		failed: false,
		points: [
			point(keysOf("orders-queue"), "aws.sqs.approximate_number_of_messages_visible", 120),
			point(keysOf("orders-queue"), "aws.sqs.approximate_age_of_oldest_message", 400, 900),
			point(keysOf("orders-queue"), "aws.sqs.number_of_messages_sent", 3600),
		],
	},
]

/** Twelve CPU points for each ECS service over the window. */
export const SPARKS: ReadonlyArray<SparkRead> = [
	{
		kind: "ecs",
		points: Arr.flatMap(["payments-api", "worker-billing", "cron-reports"], (name) =>
			Arr.makeBy(12, (index) => ({
				keys: ecsKeys(name, name === "worker-billing" ? "eu-central-1" : "us-east-1"),
				bucket: new Date(Date.UTC(2026, 9, 23, 6) + index * 30 * 60_000).toISOString(),
				metric: "aws.ecs.cpu_utilization",
				total: 20 + (index % 4) * 10,
				samples: 1,
			})),
		),
	},
]

export const TRACED: ReadonlyArray<TracedService> = [
	{ serviceName: "payments-api", errorRate: 0.01, throughput: 12, p95LatencyMs: 140 },
]

export type AwsAnswers = Readonly<{
	search?: AwsSearch
	/** Unset: the read never answers (loading). */
	status?: Answer<V2AwsIntegration>
	fleet?: Answer<ReadonlyArray<FleetRead>>
	sparks?: Answer<ReadonlyArray<SparkRead>>
	traced?: Answer<ReadonlyArray<TracedService>>
}>

const CONNECTED = { ok: status([connection(STREAM)]) }
const LOADED = {
	status: CONNECTED,
	fleet: { ok: FLEET },
	sparks: { ok: SPARKS },
	traced: { ok: TRACED },
} satisfies AwsAnswers
const ECS_ONLY = { ok: [FLEET[0]].filter((read) => read !== undefined) }

/** Every state the Foldkit view branched on. */
export const AWS_STATES: ReadonlyArray<readonly [string, AwsAnswers]> = [
	["loading", {}],
	["status-loading", { fleet: LOADED.fleet }],
	["fleet-loading", { status: CONNECTED }],
	["status-failed", { ...LOADED, status: { failed: FAILURE } }],
	["fleet-failed", { ...LOADED, fleet: { failed: FAILURE } }],
	["loaded", LOADED],
	["sparks-loading", { status: CONNECTED, fleet: LOADED.fleet, traced: LOADED.traced }],
	["ec2", { ...LOADED, search: { tab: "ec2" } }],
	["load-balancers", { ...LOADED, search: { tab: "loadBalancers" } }],
	["rds", { ...LOADED, search: { tab: "rds" } }],
	["lambda", { ...LOADED, search: { tab: "lambda" } }],
	["sqs", { ...LOADED, search: { tab: "sqs" } }],
	["scope-hot", { ...LOADED, search: { scope: "hot" } }],
	["region", { ...LOADED, search: { region: "eu-central-1" } }],
	["query", { ...LOADED, search: { q: "pay" } }],
	["query-empty", { ...LOADED, search: { q: "nothing-matches" } }],
	["not-traced", { ...LOADED, traced: { ok: [] } }],
	["kind-failed", { ...LOADED, fleet: { ok: [{ kind: "ecs", failed: true, points: [] }] } }],
	["no-connection", { ...LOADED, status: { ok: status([]) }, fleet: { ok: [] } }],
	["unavailable", { ...LOADED, status: { ok: status([], false) }, fleet: { ok: [] } }],
	["metrics-off", { ...LOADED, status: { ok: status([connection(null)]) }, fleet: { ok: [] } }],
	["waiting", { ...LOADED, fleet: { ok: [] } }],
	[
		"waiting-error",
		{
			...LOADED,
			status: { ok: status([connection(STREAM, { metrics_last_error: "Firehose delivery failed" })]) },
			fleet: { ok: [] },
		},
	],
	["unconnected-metrics", { ...LOADED, status: { ok: status([]) }, fleet: ECS_ONLY }],
	[
		"custom-range",
		{ ...LOADED, search: { startTime: "2026-10-23 08:00:00", endTime: "2026-10-23 10:00:00" } },
	],
]
