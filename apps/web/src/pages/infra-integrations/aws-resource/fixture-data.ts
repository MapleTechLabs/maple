/** The AWS resource page's fixture series and states, shared by its baselines, parity, stories and lab. */
import { AWS_INFRA_KINDS, type AwsInfraKindId } from "@maple/domain/aws-infra"
import { DateTime, Number as Num, Array as Arr } from "effect"
import type { BucketPoint } from "../model/aws/data"
import type { TracedService } from "../model/kit/traced"
import type { InfraAwsResourceSearch } from "../../../route/search"
import { type Answer, FAILURE, NOW } from "../aws-list/fixture-data"

export { type Answer, FAILURE, NOW }

export type AwsResourceSearch = typeof InfraAwsResourceSearch.Type

/** A value per metric of the kind, per half hour over the 6h window. */
const VALUES = new Map<string, number>([
	["cpu", 45],
	["memory", 85],
	["networkIn", 4_000_000],
	["networkOut", 2_500_000],
	["statusFailed", 0],
	["requests", 6000],
	["target5xx", 90],
	["elb5xx", 10],
	["responseTime", 0.18],
	["connections", 32],
	["freeStorage", 40_000_000_000],
	["freeMemory", 2_000_000_000],
	["invocations", 2000],
	["errors", 4],
	["throttles", 1],
	["duration", 120],
	["visible", 40],
	["oldestAge", 180],
	["sent", 900],
])

export const seriesOf = (kind: AwsInfraKindId): ReadonlyArray<BucketPoint> =>
	Arr.flatMap(
		Arr.makeBy(12, (index) => index),
		(index) =>
			Arr.map(AWS_INFRA_KINDS[kind].metrics, (metric) => ({
				bucket: DateTime.formatIso(
					DateTime.makeUnsafe(
						Num.sum(Date.UTC(2026, 9, 23, 6), Num.multiply(Num.multiply(index, 30), 60_000)),
					),
				),
				metric: metric.name,
				total: Num.multiply(
					VALUES.get(metric.key) ?? 1,
					Num.sum(1, Num.divideUnsafe(Num.remainder(index, 3), 10)),
				),
				samples: 1,
			})),
	)

export const TRACED: ReadonlyArray<TracedService> = [
	{ serviceName: "payments-api", errorRate: 0.012, throughput: 4.2, p95LatencyMs: 182 },
]

export type AwsResourceAnswers = Readonly<{
	kind?: string
	name?: string
	search?: AwsResourceSearch
	/** Unset: the read never answers (loading). */
	series?: Answer<ReadonlyArray<BucketPoint>>
	traced?: Answer<ReadonlyArray<TracedService>>
	/** False holds the chart library unloaded. */
	charts?: boolean
}>

const ECS_SEARCH = { cluster: "prod", region: "us-east-1", account: "123456789012" }
const ECS = {
	kind: "ecs",
	name: "payments-api",
	search: ECS_SEARCH,
	series: { ok: seriesOf("ecs") },
	traced: { ok: TRACED },
} satisfies AwsResourceAnswers

const other = (kind: AwsInfraKindId, name: string, search: AwsResourceSearch = { region: "us-east-1" }) =>
	({ kind, name, search, series: { ok: seriesOf(kind) } }) satisfies AwsResourceAnswers

/** Every state the Foldkit view branched on. */
export const AWS_RESOURCE_STATES: ReadonlyArray<readonly [string, AwsResourceAnswers]> = [
	["loading", { kind: "ecs", name: "payments-api", search: ECS_SEARCH }],
	["loaded", ECS],
	["charts-loading", { ...ECS, charts: false }],
	["not-traced", { ...ECS, traced: { ok: [] } }],
	["traced-loading", { kind: ECS.kind, name: ECS.name, search: ECS.search, series: ECS.series }],
	["traced-failed", { ...ECS, traced: { failed: FAILURE } }],
	["failed", { ...ECS, series: { failed: FAILURE } }],
	["no-data", { ...ECS, series: { ok: [] } }],
	["unknown-kind", { kind: "dynamodb", name: "orders", search: { region: "us-east-1" } }],
	["no-region", { ...ECS, search: { cluster: "prod" } }],
	["ec2", other("ec2", "i-0abc123")],
	[
		"load-balancer",
		other("loadBalancers", "app/prod-alb/50dc6c495c0c9188", {
			region: "us-east-1",
			account: "123456789012",
		}),
	],
	["load-balancer-no-account", other("loadBalancers", "app/prod-alb/50dc6c495c0c9188")],
	["rds", other("rds", "orders-db")],
	["lambda", { ...other("lambda", "payments-api"), traced: { ok: TRACED } }],
	["sqs", other("sqs", "orders-queue", { region: "us-east-1", account: "123456789012" })],
	[
		"custom-range",
		{
			...ECS,
			search: { ...ECS_SEARCH, startTime: "2026-10-23 08:00:00", endTime: "2026-10-23 10:00:00" },
		},
	],
]
