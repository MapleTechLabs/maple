// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Evals tab's reads and links, as the Foldkit `evals.scene` test checked them.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import type { AiEvaluatorSummary } from "@maple/domain/http"
import { Array as Arr, Effect, Option, Schema, type Scope } from "effect"
import { assert, describe, expect, it } from "vitest"
import { EVALS_NOW_MS, EVALS_WINDOW } from "../../../../lab/agent-evals-fixture"
import { Navigate } from "../../../app-requests"
import { EvaluatorsArgs } from "../../../queries/agent-evals"
import { agentFixtureContext } from "../fixtures"
import { RefreshAgentSessions } from "../Parts"
import { CompleteEvalsReloadSpin, EvalsMessage, EvalsPageNoDeps } from "./EvalsPage"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const props = (search: { readonly timePreset?: string }) => ({ search, ...agentFixtureContext("org_story") })
const WINDOW = { window: EVALS_WINDOW, nowMs: EVALS_NOW_MS }

const evaluator = (name: string, overrides: Partial<AiEvaluatorSummary> = {}): AiEvaluatorSummary => ({
	name,
	scoreCount: 10,
	passCount: 8,
	failCount: 2,
	valueCount: 10,
	avgValue: 0.75,
	errorCount: 0,
	traceCount: 9,
	filterablePassCount: 8,
	filterableFailCount: 2,
	sources: ["log"],
	annotatorKinds: ["llm"],
	lastSeen: "2026-11-20 11:00:00",
	...overrides,
})

const argsOf = (s: Story.Steps<typeof EvalsPageNoDeps>, name: string) =>
	Option.getOrUndefined(Arr.findFirst(s.queryInfo, (info) => info.name === name))?.args

/** The pending navigation's URL, resolved. */
const navigated = (s: Story.Steps<typeof EvalsPageNoDeps>) => {
	const args = Option.getOrUndefined(Arr.findFirst(s.pending, (r) => r.command.name === Navigate.key))
		?.command.args
	s.resolve(Navigate, Component.noop)
	return typeof args === "object" && args !== null && "url" in args
		? decodeURIComponent(String(args.url))
		: null
}

describe("agent evals reads", () => {
	it("a resolved window reads the evaluators once, up to now on a preset", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(EvalsPageNoDeps, props({ timePreset: "1w" }))
					assert.isUndefined(argsOf(s, "evaluators"))
					s.loaded("window", WINDOW)
					assert.deepStrictEqual(
						Schema.decodeUnknownSync(EvaluatorsArgs)(argsOf(s, "evaluators")),
						{
							orgId: "org_story",
							...EVALS_WINDOW,
						},
					)
					s.keepPending("evaluators")
				}),
			),
		).resolves.toBeUndefined())

	it("Reload re-reads the window and refreshes the reads; the spinner stops on its own version", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(EvalsPageNoDeps, props({}))
					s.loaded("window", WINDOW).keepPending("evaluators")
					s.send(EvalsMessage.ClickedReload())
					s.resolve(RefreshAgentSessions, Component.noop)
					assert.propertyVal(argsOf(s, "window"), "refreshVersion", 1)
					s.loaded("window", { ...WINDOW, nowMs: EVALS_NOW_MS + 60_000 }).keepPending("evaluators")
					assert.isTrue(s.model.isReloading)
					s.resolve(CompleteEvalsReloadSpin, EvalsMessage.CompletedReloadSpin({ version: 1 }))
					assert.isFalse(s.model.isReloading)
				}),
			),
		).resolves.toBeUndefined())

	it("a picked range is a push that keeps the search; reset returns to the default preset", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(EvalsPageNoDeps, props({ timePreset: "1d" }))
					s.loaded("window", WINDOW).keepPending("evaluators")
					s.send(
						EvalsMessage.PickedTimeRange({
							patch: { startTime: undefined, endTime: undefined, timePreset: "6h" },
						}),
					)
					assert.strictEqual(navigated(s), "/agent-sessions/evals?timePreset=6h")
					s.send(EvalsMessage.ClickedResetTimeRange())
					assert.strictEqual(navigated(s), "/agent-sessions/evals?timePreset=1w")
				}),
			),
		).resolves.toBeUndefined())
})

describe("agent evals view", () => {
	const shown = (rows: ReadonlyArray<AiEvaluatorSummary>) =>
		Effect.gen(function* () {
			const s = yield* HtmlScene.make(EvalsPageNoDeps, props({ timePreset: "1w" }))
			s.given({ refreshVersion: 0, isReloading: false }, { window: WINDOW, evaluators: rows })
			return s
		})

	it("each evaluator links to its page in the same window, with its pass rate", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown([
						evaluator("faithfulness", { scoreCount: 4 }),
						evaluator("answer_relevance", { scoreCount: 40 }),
					])
					s.expect(HtmlLocator.role("link", { name: /answer_relevance/ })).toHaveAttribute(
						"href",
						"/agent-sessions/evals/answer_relevance?timePreset=1w",
					)
					s.expect(Locator.text("80.0%")).toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an evaluator with no verdicts and no values shows a dash for pass rate and mean", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown([
						evaluator("labels_only", { passCount: 0, failCount: 0, valueCount: 0, avgValue: 0 }),
					])
					s.expect(Locator.text("labels_only")).toExist()
					s.expect(Locator.text("80.0%")).toBeAbsent()
					s.expect(HtmlLocator.role("link", { name: /labels_only/ })).toHaveText(
						/labels_only\s*[\d.K]+\s*-/,
					)
				}),
			),
		).resolves.toBeUndefined())

	it("no scores in the window says how scores arrive", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* shown([])
					s.expect(Locator.text("No eval scores in this window")).toExist()
					s.expect(Locator.text("gen_ai.evaluation.result")).toExist()
				}),
			),
		).resolves.toBeUndefined())
})
