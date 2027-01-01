// What `/infra/kubernetes/services[/$serviceName]` asks for, ported from the Foldkit lens scene test
// (`page/infra/kubernetes/service/lens.scene.test.ts`) and the page's own update branches.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, expect, it } from "vitest"

import { fixtureNativeContext } from "../../../context"
import { RefreshInfra } from "../../../queries/infra"
import { RetryInfraPods, RetryLensOverview } from "../../../queries/kubernetes"
import { LINKED, NOW, OVERVIEW, SERVICE_NAME, WINDOW } from "./fixture-data"
import { serviceLensFixtureProps } from "./fixtures"
import { CompleteLensReloadSpin, ServiceLensMessage as Msg, ServiceLensPageNoDeps } from "./ServiceLensPage"
import { DEFAULT_PRESET } from "./view-parts"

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

it("service lens", async () => {
	// a picked service asks for the unscoped pod page first, then the workload's once it lands
	await expect(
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
	).resolves.toBeUndefined()

	// the service link carries the window on screen, not the service page's own default
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					ServiceLensPageNoDeps,
					serviceLensFixtureProps("org_acme", { serviceName: SERVICE_NAME }),
				)
				s.loaded("chartRuntime", {})
				s.loaded("themeColors", {})
				s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
				s.loaded("linked", LINKED)
				s.expect(HtmlLocator.role("link", { name: "Open the service" })).toHaveAttribute(
					"href",
					`/services/${SERVICE_NAME}?timePreset=${DEFAULT_PRESET}`,
				)
				Arr.forEach(["names", "overview", "pods", "cpu"] as const, (name) => s.keepPending(name))
			}),
		),
	).resolves.toBeUndefined()

	// a failed workload lookup is a failure to retry, not a service without a workload
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* HtmlScene.make(
					ServiceLensPageNoDeps,
					serviceLensFixtureProps("org_acme", { serviceName: SERVICE_NAME }),
				)
				s.loaded("chartRuntime", {})
				s.loaded("themeColors", {})
				s.loaded("window", { window: WINDOW, nowMs: NOW, locale: "en-US" })
				s.loaded("overview", OVERVIEW)
				s.loadFailed("linked", toLoadFailure(new Error("down")))
				s.expect(Locator.text("Couldn't load this service")).toExist()
				s.expect(Locator.text("No Kubernetes workload", { exact: false })).toBeAbsent()
				Arr.forEach(["names", "pods"] as const, (name) => s.keepPending(name))
			}),
		),
	).resolves.toBeUndefined()

	// the rail's service names follow the namespace pin, in the payload and the key
	await expect(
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
	).resolves.toBeUndefined()

	// Try again refetches its own read; Reload re-reads every infra read
	await expect(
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
	).resolves.toBeUndefined()
})
