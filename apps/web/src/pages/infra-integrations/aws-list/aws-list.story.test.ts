// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/aws` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { componentHtml } from "@maple/views/testing/render"
import { DateTime, Array as Arr, Effect, Option, type Scope } from "effect"
import { fromString } from "@/route/url"
import { assert, describe, expect, it, test } from "vitest"
import type { FleetRead } from "../model/aws/data"
import { AppRoute, hrefOf, urlToAppRoute } from "../../../route"
import { Navigate } from "../../../app-requests"
import { RefreshAwsInfra, RetryAwsFleet, RetryAwsStatus } from "../../../queries/aws-infra"
import { AwsListPageNoDeps } from "./AwsListPage"
import { AwsListMessage as Msg, type AwsSearch, CompleteAwsReloadSpin } from "./def"
import { connection, NOW, status, STREAM, TRACED } from "./fixture-data"
import { awsFixtureLayer, awsFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW = { startTime: "2026-10-23 06:00:00", endTime: "2026-10-23 12:00:00" }
const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }

const cpu = (name: string, percent: number) => ({
	keys: [name, "prod", "us-east-1", "123456789012"],
	metric: "aws.ecs.cpu_utilization",
	total: percent,
	samples: 1,
	peak: percent,
	lastSeen: "2026-10-23T12:00:00.000Z",
})

const ECS: ReadonlyArray<FleetRead> = [
	{ kind: "ecs", failed: false, points: [cpu("payments-api", 40), cpu("worker-billing", 92)] },
]

type Connections = Parameters<typeof status>[0]

/** The page drawn with the window, the connections and the fleet answered. */
const drawn = (connections: Connections, fleet: ReadonlyArray<FleetRead>, search: AwsSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AwsListPageNoDeps, awsFixtureProps("org_acme", search))
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("status", status(connections))
		s.loaded("fleet", fleet)
		s.loaded("traced", TRACED)
		if (fleet.length > 0) s.keepPending("sparks")
		return s
	})

const listed = (search: AwsSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(AwsListPageNoDeps, awsFixtureProps("org_acme", search))
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("status", status([connection(STREAM)]))
		s.loaded("traced", TRACED)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof listed>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

const navigatedTo = (s: Steps): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("aws resource links", () => {
	test("a resource's URL reads back as its kind, name and keys", () => {
		const href = hrefOf(
			AppRoute.InfraAwsResource({
				kind: "loadBalancers",
				name: "app/prod-alb/50dc6c495c0c9188",
				search: { region: "us-east-1", account: "123456789012" },
			}),
		)
		expect(urlToAppRoute(Option.getOrThrow(fromString(`https://app.maple.dev${href}`)))).toMatchObject({
			_tag: "InfraAwsResource",
			kind: "loadBalancers",
			name: "app/prod-alb/50dc6c495c0c9188",
			search: { region: "us-east-1", account: "123456789012" },
		})
	})
	test("a load balancer's slashed name still routes after the edge decodes %2F", () => {
		const url =
			"https://app.maple.dev/infra/aws/loadBalancers/app/prod-alb/50dc6c495c0c9188?region=%22us-east-1%22"
		expect(urlToAppRoute(Option.getOrThrow(fromString(url)))).toMatchObject({
			_tag: "InfraAwsResource",
			kind: "loadBalancers",
			name: "app/prod-alb/50dc6c495c0c9188",
		})
	})
})

describe("aws list", () => {
	it("an account without a metric stream says metrics are off, not that it is healthy", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([connection(null)], [])
					s.expect(Locator.text("Metrics are off")).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Stream metrics" })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("a stream that has sent nothing yet waits, and names its regions", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([connection(STREAM)], [])
					s.expect(Locator.text("Waiting for the first metrics")).toHaveCount(1)
					s.expect(
						Locator.text("us-east-1, eu-central-1 once the stack is deployed again", {
							exact: false,
						}),
					).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("no connection is the connect on-ramp", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([], [])
					s.expect(HtmlLocator.role("link", { name: "Connect AWS" })).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("metrics that arrive show even without a connection in Maple", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						[],
						[{ kind: "ecs", failed: false, points: [cpu("payments-api", 40)] }],
					)
					s.expect(HtmlLocator.role("link", { name: /payments-api/ })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: "Connect AWS" })).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("the first reporting kind shows, with its sparklines read once the fleet names it", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed()
					assert.isUndefined(argsOf(s, "sparks"))
					s.loaded("fleet", ECS)
					assert.deepInclude(argsOf(s, "sparks"), { ...WINDOW, kinds: ["ecs"] })
					s.keepPending("sparks")
				}),
			),
		).resolves.toBeUndefined())

	it("a tab in the URL reads that kind's sparklines", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed({ tab: "lambda" })
					s.loaded("fleet", [...ECS, { kind: "lambda", failed: false, points: [] }])
					assert.deepInclude(argsOf(s, "sparks"), { kinds: ["lambda"] })
					s.keepPending("sparks")
				}),
			),
		).resolves.toBeUndefined())

	it("a band cell filters the table to its resources, and leaving it drops the scope", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([connection(STREAM)], ECS, { scope: "hot" })
					s.expect(HtmlLocator.role("link", { name: /worker-billing/ })).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /payments-api/ })).toHaveCount(0)
					const story = yield* listed({ scope: "hot" })
					story.loaded("fleet", ECS)
					story.keepPending("sparks")
					story.send(Msg.ClickedScope({ scope: undefined })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(story), "/infra/aws")
				}),
			),
		).resolves.toBeUndefined())

	it("Try again retries its own read; Reload re-reads the connections and every metric read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed()
					s.loaded("fleet", ECS)
					s.keepPending("sparks")
					s.send(Msg.ClickedRetryStatus())
						.expectHas(RetryAwsStatus)
						.resolve(RetryAwsStatus, Component.noop)
					s.send(Msg.ClickedRetryFleet())
						.expectHas(RetryAwsFleet)
						.resolve(RetryAwsFleet, Component.noop)
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshAwsInfra).resolve(RefreshAwsInfra, Component.noop)
					s.resolve(CompleteAwsReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("an hour's sparkline joins points read 5 minutes apart into one line", async () => {
		const points = Arr.makeBy(12, (index) => ({
			keys: ["payments-api", "prod", "us-east-1", "123456789012"],
			bucket: DateTime.formatIso(
				DateTime.makeUnsafe(Date.parse("2026-10-23T11:00:00Z") + index * 300_000),
			),
			metric: "aws.ecs.cpu_utilization",
			total: 40,
			samples: 1,
		}))
		const html = await componentHtml(
			AwsListPageNoDeps,
			awsFixtureProps("org_acme", { timePreset: "1h" }),
			awsFixtureLayer({
				status: { ok: status([connection(STREAM)]) },
				fleet: { ok: [{ kind: "ecs", failed: false, points: [cpu("payments-api", 40)] }] },
				sparks: { ok: [{ kind: "ecs", points }] },
				traced: { ok: TRACED },
			}),
		)
		// A flat line over a 0 floor sits at the top; a broken one would draw lone dots (`h0.01`).
		expect(html).toContain('d="M0 2 L')
	})
})
