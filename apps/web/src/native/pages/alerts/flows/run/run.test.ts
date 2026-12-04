// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { stepBar, stepDuration, stepTook } from "../../../../model/alerts/flows/run"
import { FLOW, RUN } from "../../../../model/alerts/flows/test-fixtures"
import { RefreshAlertFlows } from "../../../../queries/alert-flows"
import { flowRunFixtureProps } from "./fixtures"
import { FlowRunPageNoDeps } from "./FlowRunPage"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

/** The page entered with the fixture run read; its flow not yet. */
const entered = Effect.gen(function* () {
	const s = yield* HtmlScene.make(FlowRunPageNoDeps, flowRunFixtureProps("org_story"))
	s.loaded("run", RUN)
	return s
})

describe("alert flow run page", () => {
	it("a flow that could not be read says so and reads again on Try again", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered
					s.loadFailed("flow", toLoadFailure(new Error("network")))
					s.expect(Locator.text("Couldn't load this run's flow")).toExist()
					s.click(HtmlLocator.role("button", { name: "Try again" })).expectExact(
						RefreshAlertFlows.make({}),
					)
					s.resolve(RefreshAlertFlows, Component.noop)
					s.loaded("flow", FLOW)
					s.expect(Locator.text("Couldn't load this run's flow")).toBeAbsent()
					s.expect(HtmlLocator.role("heading", { name: /Checkout outage/ })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a deleted flow is no failure: the run reads on with generic step labels", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* entered
					s.loadFailed("flow", {
						...toLoadFailure(new Error("gone")),
						code: "alert_flow_not_found",
					})
					s.expect(Locator.text("Couldn't load this run's flow")).toBeAbsent()
					s.expect(HtmlLocator.role("table", { name: "Run steps" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an id that is no run's reads nothing and says the run is unavailable", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(
						FlowRunPageNoDeps,
						flowRunFixtureProps("org_story", "not-a-run"),
					)
					s.expect(Locator.text("This run is unavailable")).toExist()
					assert.strictEqual(s.pending.length, 0)
				}),
			),
		).resolves.toBeUndefined())

	it("a run that is gone says so instead of an error", () =>
		expect(
			story(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(FlowRunPageNoDeps, flowRunFixtureProps("org_story"))
					s.loadFailed("run", {
						...toLoadFailure(new Error("gone")),
						code: "alert_flow_run_not_found",
					})
					s.expect(Locator.text("This run is unavailable")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("a run's steps", () => {
	const step = (started: string, ended: string | null) => ({
		node_id: "n",
		port: null,
		outcome: "passed" as const,
		detail: null,
		output: null,
		started_at: started,
		ended_at: ended,
	})

	it("times each step and places it on the run's timeline", () => {
		assert.strictEqual(stepDuration("2026-12-01T10:00:00Z", "2026-12-01T10:03:02Z"), "3m 2s")
		assert.strictEqual(stepDuration("2026-12-01T10:00:00Z", "2026-12-01T10:00:00.200Z"), "<1s")
		assert.strictEqual(stepDuration("2026-12-01T10:00:00Z", null), "running")
		const run = {
			started_at: "2026-12-01T10:00:00Z",
			ended_at: "2026-12-01T10:10:00Z",
			steps: [step("2026-12-01T10:05:00Z", "2026-12-01T10:10:00Z")],
		}
		const bar = stepBar(run, run.steps[0] ?? step("", null))
		assert.deepStrictEqual(bar, { left: 50, width: 50 })
	})

	it("says what a step took: waiting, no output, or its output", () => {
		assert.strictEqual(stepTook(step("2026-12-01T10:00:00Z", null)), "waiting")
		assert.strictEqual(stepTook(step("2026-12-01T10:00:00Z", "2026-12-01T10:00:01Z")), "no output")
		assert.strictEqual(
			stepTook({ ...step("2026-12-01T10:00:00Z", "2026-12-01T10:00:01Z"), port: "no_match" }),
			"no match",
		)
	})
})
