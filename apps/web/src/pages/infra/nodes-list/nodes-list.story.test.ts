// What `/infra/kubernetes/nodes` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator, Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Navigate } from "../../../app-requests"
import { RefreshInfra } from "../../../queries/infra"
import { RetryInfraNodes } from "../../../queries/kubernetes"
import { CompleteNodesReloadSpin, NodesListMessage as Msg, NodesListPageNoDeps } from "./NodesListPage"
import { FACETS, node, type NodeRow, type NodesSearch, NOW, WINDOW } from "./fixture-data"
import { nodesFixtureProps } from "./fixtures"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }

/** The page's Model steps with the window resolved and every read answered. */
const listed = (rows: ReadonlyArray<NodeRow>, search: NodesSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(NodesListPageNoDeps, nodesFixtureProps("org_acme", search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("nodes", rows)
		s.loaded("facets", FACETS)
		return s
	})

/** The same answers, drawn. */
const drawn = (rows: ReadonlyArray<NodeRow>, search: NodesSearch = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(NodesListPageNoDeps, nodesFixtureProps("org_acme", search))
		s.resolve(ReadRememberedFilterSections, {})
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("nodes", rows)
		s.loaded("facets", FACETS)
		return s
	})

type Steps = Effect.Success<ReturnType<typeof listed>>

const argsOf = (s: Steps, name: string): Record<string, unknown> | undefined => {
	const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (query) => query.name === name))?.args
	return typeof args === "object" && args !== null ? { ...args } : undefined
}

/** The pending navigation's URL, resolved. */
const navigatedTo = (s: {
	readonly pending: Steps["pending"]
	readonly resolve: (command: typeof Navigate, result: typeof Component.noop) => void
}): string => {
	const args = Option.getOrUndefined(
		Arr.findFirst(s.pending, (pending) => pending.command.name === Navigate.key),
	)?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args ? String(args.url) : ""
}

describe("nodes list", () => {
	it("the window turns on the filtered, capped list and the window's facets", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						NodesListPageNoDeps,
						nodesFixtureProps("org_acme", { clusters: ["prod"], q: "ip" }),
					)
					s.resolve(ReadRememberedFilterSections, {})
					assert.isUndefined(argsOf(s, "nodes"))
					s.loaded("window", WINDOW_ANSWER)
					assert.deepInclude(argsOf(s, "nodes"), { clusters: ["prod"], limit: 200 })
					assert.notProperty(argsOf(s, "nodes"), "q")
					assert.deepInclude(argsOf(s, "facets"), WINDOW)
					assert.notProperty(argsOf(s, "facets"), "clusters")
					s.keepPending("nodes").keepPending("facets")
				}),
			),
		).resolves.toBeUndefined()

		// the status scope and the search narrow the loaded fleet in the browser
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn(
						[node("live-1", 0.2), node("gone-1", 0.2, { lastSeen: "2026-10-01 09:00:00" })],
						{
							status: "ended",
						},
					)
					s.expect(Locator.text("gone-1")).toHaveCount(1)
					s.expect(Locator.text("live-1")).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined()

		// same-named nodes across clusters link apart, each keeping the window
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([
						node("worker-1", 0.8, { clusterName: "prod" }),
						node("worker-1", 0.3, { clusterName: "staging" }),
						node("worker-1", 0.1, { clusterName: "" }),
						node("solo-1", 0.2, { clusterName: "" }),
					])
					s.expect(HtmlLocator.role("link", { name: /worker-1.*cluster prod/ })).toHaveAttribute(
						"href",
						"/infra/kubernetes/nodes/worker-1?cluster=prod&timePreset=12h",
					)
					s.expect(HtmlLocator.role("link", { name: /worker-1.*cluster staging/ })).toHaveAttribute(
						"href",
						"/infra/kubernetes/nodes/worker-1?cluster=staging&timePreset=12h",
					)
					s.expect(
						Locator.and(
							Locator.tag("a"),
							Locator.attr("href", "/infra/kubernetes/nodes/worker-1?cluster=&timePreset=12h"),
						),
					).toHaveCount(1)
					s.expect(HtmlLocator.role("link", { name: /solo-1/ })).toHaveAttribute(
						"href",
						"/infra/kubernetes/nodes/solo-1?cluster=&timePreset=12h",
					)
				}),
			),
		).resolves.toBeUndefined()

		// a facet tick writes the node to the URL; Clear filters keeps only the window
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([node("live-1", 0.2)], { timePreset: "1h" })
					s.send(Msg.ToggledFacetOption({ facet: "nodeNames", name: "live-1" })).expectExact(
						Navigate,
					)
					assert.strictEqual(
						navigatedTo(s),
						"/infra/kubernetes/nodes?nodeNames=%5B%22live-1%22%5D&timePreset=1h",
					)
					s.send(Msg.ClickedClearFilters()).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/kubernetes/nodes?timePreset=1h")
				}),
			),
		).resolves.toBeUndefined()

		// a status cell writes the status to the URL, and pressing it again leaves it
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([node("live-1", 0.2)])
					s.click(HtmlLocator.role("button", { name: /Active/ })).expectExact(Navigate)
					assert.strictEqual(navigatedTo(s), "/infra/kubernetes/nodes?status=active")
				}),
			),
		).resolves.toBeUndefined()

		// a sort header puts the order in the URL, names starting ascending; the default leaves it
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([node("a", 0.2)])
					s.send(Msg.ClickedSort({ key: "cpuUtilization" }))
					assert.strictEqual(
						navigatedTo(s),
						"/infra/kubernetes/nodes?sortBy=cpuUtilization&sortDir=asc",
					)
					s.send(Msg.ClickedSort({ key: "nodeName" }))
					assert.strictEqual(navigatedTo(s), "/infra/kubernetes/nodes?sortBy=nodeName&sortDir=asc")
					const flipped = yield* listed([node("a", 0.2)], {
						sortBy: "cpuUtilization",
						sortDir: "asc",
					})
					flipped.send(Msg.ClickedSort({ key: "cpuUtilization" }))
					assert.strictEqual(navigatedTo(flipped), "/infra/kubernetes/nodes")
					// Clearing the filters keeps the order.
					flipped.send(Msg.ClickedClearFilters())
					assert.strictEqual(
						navigatedTo(flipped),
						"/infra/kubernetes/nodes?sortBy=cpuUtilization&sortDir=asc",
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("retrying the table refetches only it; Reload re-reads the window and every infra read", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed([node("a", 0.2)])
					s.send(Msg.ClickedRetryNodes())
						.expectHas(RetryInfraNodes)
						.resolve(RetryInfraNodes, Component.noop)
					s.send(Msg.ClickedReload())
					assert.isTrue(s.model.isReloading)
					s.expectHas(RefreshInfra).resolve(RefreshInfra, Component.noop)
					s.resolve(CompleteNodesReloadSpin, Msg.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
					s.keepPending("window")
				}),
			),
		).resolves.toBeUndefined()

		// an org with no nodes shows the Helm setup, whose button opens the install modal
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([])
					s.expect(Locator.text("No nodes reporting yet")).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: "Install the Helm chart" })).toHaveCount(1)
					const steps = yield* listed([])
					steps.send(Msg.ClickedOpenInstall())
					assert.isTrue(steps.model.isInstallOpen)
					steps.send(Msg.ClosedInstall())
					assert.isFalse(steps.model.isInstallOpen)
				}),
			),
		).resolves.toBeUndefined()

		// a search with no match says so, and Clear search leaves the search and status
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([node("a", 0.2)], { q: "zzz", status: "active" })
					s.expect(Locator.text('Nothing named "zzz" in this scope.')).toHaveCount(1)
					// The search box's icon button shares the name; the empty state's says it in text.
					s.click(Locator.and(Locator.tag("button"), Locator.text("Clear search"))).expectExact(
						Navigate,
					)
					assert.strictEqual(navigatedTo(s), "/infra/kubernetes/nodes")
				}),
			),
		).resolves.toBeUndefined()
	})
})

it("a search leaves one history entry however many letters it has; a filter adds its own", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* listed([node("node-a", 0.2)])
				s.send(Msg.ChangedQuery({ value: "n" }))
				s.expectExact(Navigate.make({ url: "/infra/kubernetes/nodes?q=n", isReplace: true }))
				s.resolve(Navigate, Component.noop)
				s.send(Msg.ChangedStatus({ status: "active" }))
				s.expectExact(
					Navigate.make({ url: "/infra/kubernetes/nodes?status=active", isReplace: false }),
				)
				s.resolve(Navigate, Component.noop)
			}),
		),
	).resolves.toBeUndefined()
})

it("the search takes the / shortcut", async () => {
	await expect(
		run(
			Effect.gen(function* () {
				const s = yield* drawn([node("node-a", 0.2)])
				s.expect(HtmlLocator.role("textbox")).toHaveAttribute("data-shortcut-focus", "search")
			}),
		),
	).resolves.toBeUndefined()
})
