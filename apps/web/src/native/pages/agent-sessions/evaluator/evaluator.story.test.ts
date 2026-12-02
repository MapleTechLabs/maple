// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The evaluator page's read and view, as the Foldkit `evaluator.scene` test checked them.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import type { AiEvaluationScore, AiEvaluatorSummary } from "@maple/domain/http"
import { Array as Arr, Effect, Option, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { EVALS_NOW_MS, EVALS_WINDOW } from "../../../../lab/agent-evals-fixture"
import { Navigate } from "../../../app-requests"
import type { EvaluatorDetail } from "../../../queries/agent-evals"
import { agentFixtureContext } from "../fixtures"
import { EvaluatorMessage, EvaluatorPageNoDeps } from "./EvaluatorPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (search: { readonly failing?: boolean }) => ({
	name: "faithfulness",
	search,
	...agentFixtureContext("org_story"),
})
const WINDOW = { window: EVALS_WINDOW, nowMs: EVALS_NOW_MS }

const summary: AiEvaluatorSummary = {
	name: "faithfulness",
	scoreCount: 3,
	passCount: 1,
	failCount: 2,
	valueCount: 3,
	avgValue: 0.4,
	errorCount: 0,
	traceCount: 3,
	filterablePassCount: 1,
	filterableFailCount: 2,
	sources: ["log"],
	annotatorKinds: ["llm"],
	lastSeen: "2026-11-20 11:00:00",
}

const score = (overrides: Partial<AiEvaluationScore>): AiEvaluationScore => ({
	timestamp: "2026-11-20 10:00:00",
	name: "faithfulness",
	traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
	spanId: "00f067aa0ba902b7",
	scope: "span",
	label: "fail",
	verdict: "fail",
	explanation: "Two claims are not in the context.",
	errorType: "",
	annotatorKind: "llm",
	source: "log",
	evaluatorVersion: "",
	judgeModel: "",
	serviceName: "support-agent",
	...overrides,
})

const detail: EvaluatorDetail = {
	summary,
	series: [],
	breakdown: [
		{
			serviceName: "support-agent",
			deploymentEnv: "production",
			scoreCount: 3,
			passCount: 1,
			failCount: 2,
			valueCount: 3,
			avgValue: 0.4,
			errorCount: 0,
		},
	],
	scores: [
		score({ sessionId: "sess_1", value: 0.2 }),
		score({ spanId: "1111222233334444", verdict: "pass", traceId: "a1e3c5d7f9b2468ace0f1b3d5e7f9a2c" }),
	],
}

const bucket = (at: string, passCount: number, failCount: number) => ({
	bucket: at,
	scoreCount: 4,
	passCount,
	failCount,
	valueCount: 4,
	avgValue: 0.5,
	errorCount: 0,
})

const detailArgs = (search: { readonly failing?: boolean }) =>
	Effect.gen(function* () {
		const s = yield* Story.make(EvaluatorPageNoDeps, props(search))
		s.loaded("window", WINDOW)
		const args = Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === "detail"))?.args
		s.keepPending("detail")
		return args
	})

const shown = (value: EvaluatorDetail) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(EvaluatorPageNoDeps, props({}))
		s.given({ refreshVersion: 0, isReloading: false }, { window: WINDOW, detail: value })
		return s
	})

describe("agent evaluator", () => {
	it("the read names the evaluator and a bucket, and asks for failing scores only under Failing only", () =>
		expect(
			run(
				Effect.gen(function* () {
					const all = yield* detailArgs({})
					assert.deepInclude(all, { ...EVALS_WINDOW, name: "faithfulness" })
					assert.notProperty(all, "verdict")
					assert.propertyVal(yield* detailArgs({ failing: true }), "verdict", "fail")
				}),
			),
		).resolves.toBeUndefined())

	it("Failing only writes the URL", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(EvaluatorPageNoDeps, props({}))
					s.loaded("window", WINDOW).loaded("detail", detail)
					s.send(EvaluatorMessage.ToggledFailingOnly())
					const args = Option.getOrUndefined(
						Arr.findFirst(s.pending, (r) => r.command.name === Navigate.key),
					)?.command.args
					assert.deepStrictEqual(args, {
						url: "/agent-sessions/evals/faithfulness?failing=true",
						isReplace: false,
					})
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined())

	it("a score links its session and its trace at the graded span, with no time bounds a late score would miss", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown(detail)
					s.expect(Locator.text("33.3%")).toExist()
					s.expect(Locator.text("Two claims are not in the context.")).toExist()
					s.expect(HtmlLocator.role("link", { name: "sess_1" })).toHaveAttribute(
						"href",
						"/agent-sessions/sess_1?span=00f067aa0ba902b7",
					)
					s.expect(HtmlLocator.role("link", { name: "4bf92f3577b3" })).toHaveAttribute(
						"href",
						"/traces/4bf92f3577b34da6a3ce929d0e0e4736?spanId=00f067aa0ba902b7",
					)
					s.expect(HtmlLocator.role("switch", { name: "Failing only" })).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a score with no trace links nowhere, and an evaluator with no verdicts draws no pass-rate chart", () =>
		expect(
			run(
				Effect.gen(function* () {
					const numeric = yield* shown({
						...detail,
						series: [bucket("2026-11-20 09:00:00", 0, 0), bucket("2026-11-20 10:00:00", 0, 0)],
						scores: [score({ traceId: "", verdict: "", label: "" })],
					})
					numeric.expect(Locator.text("Two claims are not in the context.")).toExist()
					numeric.expect(HtmlLocator.role("link", { name: /^4bf92f/ })).toBeAbsent()
					numeric.expect(Locator.text("Pass rate over time")).toBeAbsent()
					const trend = yield* shown({
						...detail,
						series: [bucket("2026-11-20 09:00:00", 3, 1), bucket("2026-11-20 10:00:00", 0, 4)],
					})
					trend.expect(Locator.text("Pass rate over time")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an evaluator with no scores in the window says how scores arrive", () =>
		expect(
			run(
				Effect.gen(function* () {
					const { summary: _summary, ...empty } = detail
					const s = yield* shown({ ...empty, scores: [], breakdown: [] })
					s.expect(Locator.text("No scores from this evaluator in this window")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
