// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/aws/$kind/$name` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { LinkedCursorMessage } from "@maple/views/kit/charts/LinkedCursor"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import type { BucketPoint } from "../model/aws/data"
import { RefreshAwsInfra, RetryAwsSeries } from "../../../queries/aws-infra"
import {
	AwsResourceMessage as Msg,
	AwsResourcePageNoDeps,
	CompleteAwsResourceReloadSpin,
} from "./AwsResourcePage"
import { type AwsResourceAnswers, NOW } from "./fixture-data"
import { awsResourceFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-23 06:00:00", endTime: "2026-10-23 12:00:00" }
const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }

type Target = Pick<AwsResourceAnswers, "kind" | "name" | "search">

const entered = (target: Target) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AwsResourcePageNoDeps, awsResourceFixtureProps("org_acme", target))
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", WINDOW_ANSWER)
		return s
	})

/** The page drawn with its series answered, its charts still loading; the traced read stays open unless answered. */
const drawn = (target: Target, points: ReadonlyArray<BucketPoint>) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AwsResourcePageNoDeps, awsResourceFixtureProps("org_acme", target))
		s.keepPending("chartRuntime").keepPending("themeColors")
		s.loaded("window", WINDOW_ANSWER)
		if (target.kind !== "dynamodb") s.loaded("series", points)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Pick<Steps, "queryInfo">, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

const point = (metric: string, total: number): BucketPoint => ({
	bucket: "2026-10-23T11:00:00.000Z",
	metric,
	total,
	samples: 1,
})

const CONSOLE = HtmlLocator.role("link", { name: /Open in AWS console/ })

describe("aws resource", () => {
	it("an ECS service reads its own series and the traced services", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({
						kind: "ecs",
						name: "payments-api",
						search: { cluster: "prod", region: "us-east-1", account: "123456789012" },
					})
					assert.deepInclude(argsOf(s, "series"), {
						kind: "ecs",
						keys: ["payments-api", "prod", "us-east-1", "123456789012"],
					})
					assert.deepInclude(argsOf(s, "traced"), WINDOW)
					s.keepPending("series").keepPending("traced")
				}),
			),
		).resolves.toBeUndefined())

	it("an instance runs as no traced service, so its page never asks", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({
						kind: "ec2",
						name: "i-0abc",
						search: { region: "eu-central-1" },
					})
					assert.isDefined(argsOf(s, "series"))
					assert.isUndefined(argsOf(s, "traced"))
					s.keepPending("series")
				}),
			),
		).resolves.toBeUndefined())

	it("a hot service says so beside its name, and opens on itself in the AWS console", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						{
							kind: "ecs",
							name: "worker-billing",
							search: { cluster: "jobs", region: "us-east-1" },
						},
						[point("aws.ecs.memory_utilization", 92)],
					)
					s.keepPending("traced")
					s.expect(Locator.text("CPU or memory above 80%")).toHaveCount(1)
					s.expect(CONSOLE).toHaveAttribute(
						"href",
						"https://us-east-1.console.aws.amazon.com/ecs/v2/clusters/jobs/services/worker-billing/health?region=us-east-1",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a load balancer and a queue open on themselves in the AWS console", () =>
		expect(
			run(
				Effect.gen(function* () {
					const balancer = yield* drawn(
						{
							kind: "loadBalancers",
							name: "app/prod-alb/50dc6c495c0c9188",
							search: { region: "us-east-1", account: "123456789012" },
						},
						[point("aws.application_elb.request_count", 10)],
					)
					balancer
						.expect(CONSOLE)
						.toHaveAttribute(
							"href",
							"https://us-east-1.console.aws.amazon.com/ec2/home?region=us-east-1#LoadBalancer:loadBalancerArn=arn%3Aaws%3Aelasticloadbalancing%3Aus-east-1%3A123456789012%3Aloadbalancer%2Fapp%2Fprod-alb%2F50dc6c495c0c9188",
						)
					const queue = yield* drawn(
						{
							kind: "sqs",
							name: "orders",
							search: { region: "eu-central-1", account: "123456789012" },
						},
						[point("aws.sqs.number_of_messages_sent", 10)],
					)
					queue
						.expect(CONSOLE)
						.toHaveAttribute(
							"href",
							"https://eu-central-1.console.aws.amazon.com/sqs/v3/home?region=eu-central-1#/queues/https%3A%2F%2Fsqs.eu-central-1.amazonaws.com%2F123456789012%2Forders",
						)
				}),
			),
		).resolves.toBeUndefined())

	it("a region that is not an AWS region gets no console link", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						{
							kind: "sqs",
							name: "orders",
							search: { region: "evil.example/#", account: "123456789012" },
						},
						[point("aws.sqs.number_of_messages_sent", 10)],
					)
					s.expect(CONSOLE).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a failed traced read says so instead of loading forever", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						{ kind: "lambda", name: "notifications-sender", search: { region: "us-east-1" } },
						[point("aws.lambda.invocations", 10)],
					)
					s.loadFailed("traced", toLoadFailure(new Error("boom")))
					s.expect(Locator.text("Couldn't load the traced service")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a kind Maple does not read asks nothing and says so", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn({ kind: "dynamodb", name: "orders", search: {} }, [])
					assert.isUndefined(argsOf(s, "series"))
					assert.isUndefined(argsOf(s, "traced"))
					s.expect(Locator.text("Maple does not read this kind of resource")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("Try again retries the series; Reload re-reads every AWS read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({ kind: "ec2", name: "i-0abc", search: { region: "us-east-1" } })
					s.loadFailed("series", toLoadFailure(new Error("boom")))
					s.send(Msg.ClickedRetry())
						.expectHas(RetryAwsSeries)
						.resolve(RetryAwsSeries, Component.noop)
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshAwsInfra).resolve(RefreshAwsInfra, Component.noop)
					s.resolve(CompleteAwsResourceReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("dragging across AWS charts zooms the URL while preserving scope params", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered({
						kind: "ec2",
						name: "i-0abc",
						search: { region: "us-east-1", timePreset: "6h" },
					})
					s.keepPending("series")
					s.send(
						Msg.GotLinkedCursor({
							message: LinkedCursorMessage.SelectedChartRange({
								startMs: Date.UTC(2026, 9, 23, 9),
								endMs: Date.UTC(2026, 9, 23, 10),
							}),
						}),
					).expectExact(Navigate)
					const args = Option.getOrUndefined(
						Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
					)?.command.args
					s.resolve(Navigate, Component.noop)
					const url =
						typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
					assert.include(url, "/infra/aws/ec2/i-0abc?")
					assert.include(url, "region=us-east-1")
					assert.include(url, "startTime=")
					assert.notInclude(url, "timePreset=6h")
				}),
			),
		).resolves.toBeUndefined())
})
