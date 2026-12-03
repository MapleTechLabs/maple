// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/kubernetes/services[/$serviceName]` asks for, ported from the Foldkit lens scene test
// (`page/infra/kubernetes/service/lens.scene.test.ts`) and the page's own update branches.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import { RetryInfraPods, RetryLensOverview } from "../../../queries/kubernetes"
import { LINKED, NOW, OVERVIEW, RAIL_NAMES, RAIL_WORKLOADS, SERVICE_NAME, WINDOW } from "./fixture-data"
import { serviceLensFixtureProps } from "./fixtures"
import { CompleteLensReloadSpin, ServiceLensMessage as Msg, ServiceLensPageNoDeps } from "./ServiceLensPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const entered = (serviceName?: string, pinnedNamespace: string | null = null) =>
	Effect.gen(function* () {
		const props = serviceLensFixtureProps("org_acme", serviceName === undefined ? {} : { serviceName })
		const s = yield* Story.make(ServiceLensPageNoDeps, {
			...props,
			context: { ...fixtureNativeContext({ orgId: "org_acme", timeZone: "UTC" }), pinnedNamespace },
		})
		s.loaded("chartRuntime", {})
		s.loaded("themeColors", {})
		s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
		return s
	})

type Steps = Effect.Success<ReturnType<typeof entered>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

/** Leaves these reads unanswered: the story is about what they ask for. */
const keep = (
	s: Steps,
	...names: ReadonlyArray<"names" | "workloads" | "linked" | "overview" | "pods" | "cpu">
) => Arr.forEach(names, (name) => s.keepPending(name))

const navigatedTo = (s: Steps): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("service lens", () => {
	it("with nothing picked only the rail loads", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					assert.deepInclude(argsOf(s, "names"), {
						startTime: WINDOW.startTime,
						endTime: WINDOW.endTime,
					})
					s.loaded("names", RAIL_NAMES)
					assert.deepInclude(argsOf(s, "workloads"), { services: RAIL_NAMES })
					s.loaded("workloads", RAIL_WORKLOADS)
					Arr.forEach(["linked", "overview", "pods", "cpu"], (name) =>
						assert.isUndefined(argsOf(s, name)),
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a picked service asks for the unscoped pod page first, then the workload's once it lands", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(SERVICE_NAME)
					assert.deepInclude(argsOf(s, "linked"), { services: [SERVICE_NAME] })
					assert.deepInclude(argsOf(s, "pods"), { workloadName: undefined, limit: 50 })
					assert.isUndefined(argsOf(s, "cpu"))
					s.loaded("overview", OVERVIEW)
					s.loaded("linked", LINKED)
					assert.deepInclude(argsOf(s, "pods"), {
						workloadKind: "deployment",
						workloadName: SERVICE_NAME,
						namespaces: ["shop"],
					})
					// The CPU series rides the service series' ten-minute buckets.
					assert.deepInclude(argsOf(s, "cpu"), {
						kind: "deployment",
						workloadName: SERVICE_NAME,
						namespace: "shop",
						metric: "cpu_limit",
						groupByPod: true,
						bucketSeconds: 600,
					})
					keep(s, "names", "pods", "cpu")
				}),
			),
		).resolves.toBeUndefined())

	it("picking a service keeps the rail and starts the lens body afresh", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered()
					s.loaded("names", RAIL_NAMES)
					s.loaded("workloads", RAIL_WORKLOADS)
					const railArgs = argsOf(s, "workloads")
					s.props((props) => ({ ...props, serviceName: SERVICE_NAME }))
					assert.deepEqual(argsOf(s, "workloads"), railArgs)
					assert.deepInclude(argsOf(s, "linked"), { services: [SERVICE_NAME] })
					keep(s, "linked", "overview", "pods")
				}),
			),
		).resolves.toBeUndefined())

	it("the rail's service names follow the namespace pin, in the payload and the key", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(undefined, "payments")
					assert.deepInclude(argsOf(s, "names"), { namespaces: ["payments"] })
					s.props((props) => ({
						...props,
						context: fixtureNativeContext({ orgId: "org_acme", timeZone: "UTC" }),
					}))
					assert.deepInclude(argsOf(s, "names"), { namespaces: undefined })
					s.keepPending("names")
				}),
			),
		).resolves.toBeUndefined())

	it("Try again refetches its own read; Reload re-reads every infra read", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(SERVICE_NAME)
					keep(s, "names", "linked", "overview", "pods")
					s.send(Msg.ClickedRetryOverview())
						.expectExact(RetryLensOverview)
						.resolve(RetryLensOverview, Component.noop)
					s.send(Msg.ClickedRetryPods())
						.expectExact(RetryInfraPods)
						.resolve(RetryInfraPods, Component.noop)
					s.send(Msg.ClickedReload())
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteLensReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined())

	it("a picked range or the reset navigates within the lens", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* entered(SERVICE_NAME)
					keep(s, "names", "linked", "overview", "pods")
					s.send(
						Msg.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "1h" },
						}),
					).expectExact(Navigate)
					assert.strictEqual(
						navigatedTo(s),
						`/infra/kubernetes/services/${SERVICE_NAME}?timePreset=1h`,
					)
					s.props((props) => ({ ...props, serviceName: null }))
					s.send(Msg.ClickedResetTimeRange()).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/kubernetes/services?timePreset=12h")
				}),
			),
		).resolves.toBeUndefined())
})
