// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// What `/infra/kubernetes/workloads` draws and asks for, ported from the Foldkit page's scene tests.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { ReadRememberedFilterSections } from "@maple/views/kit/filters/FilterSections"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { Navigate, ReadInfraSurfaces } from "../../../app-requests"
import { RetryInfraWorkloads } from "../../../queries/kubernetes"
import {
	FACETS,
	NOW,
	WINDOW,
	workload,
	type WorkloadRow,
	type WorkloadsAnswers,
	WORKLOADS,
} from "./fixture-data"
import { workloadsFixtureProps } from "./fixtures"
import { WorkloadsListMessage as Msg, WorkloadsListPageNoDeps } from "./WorkloadsListPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const WINDOW_ANSWER = { window: WINDOW, nowMs: NOW, locale: "en-US" }

const listed = (rows: ReadonlyArray<WorkloadRow>, answers: WorkloadsAnswers = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(WorkloadsListPageNoDeps, workloadsFixtureProps("org_acme", answers))
		s.resolve(ReadRememberedFilterSections, {}).resolve(ReadInfraSurfaces, Component.noop)
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("workloads", rows)
		s.loaded("facets", FACETS)
		return s
	})

const drawn = (rows: ReadonlyArray<WorkloadRow>, answers: WorkloadsAnswers = {}) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(WorkloadsListPageNoDeps, workloadsFixtureProps("org_acme", answers))
		s.resolve(ReadRememberedFilterSections, {}).resolve(ReadInfraSurfaces, Component.noop)
		s.loaded("window", WINDOW_ANSWER)
		s.loaded("workloads", rows)
		s.loaded("facets", FACETS)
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

describe("workloads list", () => {
	it("entry asks for the presence probe; the list and facets read the URL's kind", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(WORKLOADS, { search: { kind: "job", namespaces: ["shop"] } })
					assert.deepInclude(argsOf(s, "workloads"), {
						kind: "job",
						namespaces: ["shop"],
						limit: 200,
					})
					assert.deepInclude(argsOf(s, "facets"), { kind: "job", ...WINDOW })
				}),
			),
		).resolves.toBeUndefined())

	it("the kind pivot writes the kind and drops a name filter of the old kind", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(WORKLOADS, {
						search: { workloadNames: ["api"], namespaces: ["shop"] },
					})
					s.send(Msg.ChangedKind({ kind: "job" })).expectExact(Navigate)
					assert.strictEqual(
						navigatedTo(s),
						"/infra/kubernetes/workloads?kind=job&namespaces=%5B%22shop%22%5D",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("a header sorts, flips, then hands the order back to the server", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* listed(WORKLOADS)
					s.send(Msg.ClickedSort({ key: "restarts" }))
					assert.deepStrictEqual(s.model.sort, { key: "restarts", dir: "desc" })
					s.send(Msg.ClickedSort({ key: "restarts" }))
					assert.deepStrictEqual(s.model.sort, { key: "restarts", dir: "asc" })
					s.send(Msg.ClickedSort({ key: "restarts" }))
					assert.isNull(s.model.sort.key)
				}),
			),
		).resolves.toBeUndefined())

	it("an empty kind in a reporting cluster says so, without the install advice", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([], { presence: "reporting", search: { kind: "daemonset" } })
					s.expect(Locator.text("No DaemonSets in this window")).toHaveCount(1)
					s.expect(HtmlLocator.role("button", { name: "Install the Helm chart" })).toHaveCount(0)
					s.click(HtmlLocator.role("button", { name: "Show Jobs" })).expectExact(Navigate)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("an empty kind waits for the presence probe instead of flashing the install advice", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([], { presence: "pending" })
					s.expect(Locator.text("No Deployments reporting yet")).toHaveCount(0)
					s.expect(HtmlLocator.role("button", { name: "Install the Helm chart" })).toHaveCount(0)
				}),
			),
		).resolves.toBeUndefined())

	it("a scope narrows in the browser; Try again refetches the table alone", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* drawn([workload("hot", 0.95), workload("cool", 0.1)], {
						search: { scope: "saturated" },
					})
					s.expect(Locator.text("hot", { exact: true })).toHaveCount(1)
					s.expect(Locator.text("cool", { exact: true })).toHaveCount(0)
					const steps = yield* listed(WORKLOADS)
					steps
						.send(Msg.ClickedRetryWorkloads())
						.expectExact(RetryInfraWorkloads)
						.resolve(RetryInfraWorkloads, Component.noop)
				}),
			),
		).resolves.toBeUndefined())
})
