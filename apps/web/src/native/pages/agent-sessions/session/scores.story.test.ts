// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The session's Scores group, as the Foldkit `view-checks.scene` test checked it.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Html } from "@effect/ui/html"
import type { AiEvaluationScore } from "@maple/domain/http"
import { Effect, Schema, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { SessionScores } from "./Scores"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const score = (name: string, spanId: string, scope: string): AiEvaluationScore => ({
	timestamp: "2026-11-22 10:00:00.000000000",
	name,
	traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
	spanId,
	scope,
	label: "pass",
	verdict: "pass",
	explanation: "",
	errorType: "",
	annotatorKind: "llm",
	source: "otel",
	evaluatorVersion: "",
	judgeModel: "",
	serviceName: "agent",
})

const SCORES = [
	score("Groundedness", "00f067aa0ba902b7", "span"),
	score("Answer quality of the whole run", "", "trace"),
]

const ScoresProbe = Html.component({
	name: "SessionScoresProbe",
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div.children(
			SessionScores(h, { scores: SCORES, openSpanId: undefined, onSpan: (spanId) => spanId ?? "" }),
		),
})

describe("session scores", () => {
	it("a span score opens its span; a trace score has no span, so it is no button, and long names keep a title", () =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(ScoresProbe, {})
					s.expect(HtmlLocator.role("button", { name: /Groundedness/ })).toExist()
					s.expect(HtmlLocator.role("button", { name: /Answer quality/ })).toBeAbsent()
					s.expect(Locator.text("Answer quality of the whole run")).toHaveAttribute(
						"title",
						"Answer quality of the whole run",
					)
				}),
			),
		).resolves.toBeUndefined())
})
