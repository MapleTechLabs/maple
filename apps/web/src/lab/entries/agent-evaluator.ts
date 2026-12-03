// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect } from "effect"
import { defineNativePage } from "../../native/island"
import { agentEvaluatorPageSpec } from "../../native/pages/agent-sessions"
import { EvaluatorPageNoDeps } from "../../native/pages/agent-sessions/evaluator/EvaluatorPage"
import { type AgentAnswers, agentIslandLayers } from "../../native/pages/agent-sessions/fixtures"
import { AppRoute } from "../../route"
import { FAITHFULNESS_DETAIL, FAITHFULNESS_FAILING } from "../agent-evals-fixture"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/agent-evaluator?item=<state>`: the faithfulness evaluator's page (Effect UI) inside the real
// shell. "failing" answers as the "Failing only" read does; the switch itself writes the URL.

const ITEMS = ["detail", "failing", "no-scores", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

const answersOf = (item: Item): AgentAnswers => ({
	evaluator:
		item === "loading"
			? () => Effect.never
			: item === "failed"
				? () => Effect.fail(toLoadFailure(new Error("The warehouse is down")))
				: () =>
						Effect.succeed(
							item === "no-scores"
								? { series: [], breakdown: [], scores: [] }
								: item === "failing"
									? FAITHFULNESS_FAILING
									: FAITHFULNESS_DETAIL,
						),
})

export const lab = nativeShellLab("Agent evaluator", {
	path: "/lab/agent-evaluator",
	items: ITEMS,
	route: AppRoute.AgentSessionEvaluator({ name: "faithfulness", search: {} }),
	orgId: "org_lab_agent_evals",
	page: (item) =>
		defineNativePage(
			"AgentSessionEvaluator",
			EvaluatorPageNoDeps.pipe(Component.provide(agentIslandLayers(answersOf(item)))),
			agentEvaluatorPageSpec,
		),
})
