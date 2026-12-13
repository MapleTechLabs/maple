// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import type { AiEvaluatorSummary } from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Number as Num, Array as Arr, Effect } from "effect"
import { defineNativePage } from "../../island"
import { agentEvalsPageSpec } from "../../pages/agent-sessions"
import { EvalsPageNoDeps } from "../../pages/agent-sessions/evals/EvalsPage"
import { type AgentAnswers, agentIslandLayers } from "../../pages/agent-sessions/fixtures"
import { AppRoute } from "../../route"
import { EVALS_WINDOW, EVALUATORS } from "../agent-evals-fixture"
import type { LabData } from "../lab-state"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/agent-evals?item=<state>&data=worst`: the Evals tab (Effect UI) inside the real shell.

const ITEMS = ["list", "empty", "loading", "failed"] as const
type Item = (typeof ITEMS)[number]

/** Long evaluator names, many sources, an evaluator that always errs and one that never decides. */
const WORST: ReadonlyArray<AiEvaluatorSummary> = Arr.map(Arr.range(1, 30), (index) => ({
	name: `support_queue_human_review_rubric_for_refund_and_billing_escalations_v${index}`,
	scoreCount: Num.multiply(98_765, index),
	passCount: Num.remainder(index, 5) === 0 ? 0 : Num.multiply(90_000, index),
	failCount: Num.remainder(index, 5) === 0 ? 0 : Num.multiply(8_765, index),
	valueCount: Num.remainder(index, 3) === 0 ? 0 : Num.multiply(98_765, index),
	avgValue: 0.5,
	errorCount: index === 1 ? 98_765 : index,
	traceCount: Num.multiply(97_000, index),
	filterablePassCount: 0,
	filterableFailCount: 0,
	sources: ["log", "span_event", "offline_batch_job_with_a_long_name"],
	annotatorKinds: ["llm", "human", "code"],
	lastSeen: EVALS_WINDOW.endTime,
}))

const answersOf = (item: Item, data: LabData): AgentAnswers => ({
	evaluators:
		item === "loading"
			? () => Effect.never
			: item === "failed"
				? () => Effect.fail(toLoadFailure(new Error("The warehouse is down")))
				: () => Effect.succeed(item === "empty" ? [] : data === "worst" ? WORST : EVALUATORS),
})

export const lab = nativeShellLab("Agent evals", {
	path: "/lab/agent-evals",
	items: ITEMS,
	route: AppRoute.AgentSessionEvals({ search: {} }),
	orgId: "org_lab_agent_evals",
	page: (item, data) =>
		defineNativePage(
			"AgentSessionEvals",
			EvalsPageNoDeps.pipe(Component.provide(agentIslandLayers(answersOf(item, data)))),
			agentEvalsPageSpec,
		),
})
