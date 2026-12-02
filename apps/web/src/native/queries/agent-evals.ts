// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The agent sessions pages' reads: the resolved window, the Evals tab's evaluators and one
 * evaluator's detail. Each goes through `ReadCache` under the key the Foldkit pages built, so a
 * hovered link warms it.
 */
import { Query } from "@effect/ui"
import {
	AiEvaluationBreakdownRow,
	AiEvaluationBucket,
	AiEvaluationScore,
	AiEvaluatorSummary,
} from "@maple/domain/http"
import { LoadFailure } from "@maple/views/data/load-failure"
import { getAiEvaluator, listAiEvaluators } from "@maple/web-data/warehouse/ai-evaluations"
import { Clock, Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { resolveWindow, TimeWindow } from "../../data/time-range"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** Every agent sessions read; Try again and Reload invalidate it. */
export const AgentSessionsTag = Query.Tag("agent-sessions")

export const AgentWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type AgentWindow = typeof AgentWindow.Type

/** The window the URL's range names; the first read snaps to the minute, a Reload reads up to now. */
export class ResolveAgentWindow extends Query.Service<ResolveAgentWindow>()("maple/ResolveAgentWindow", {
	args: {
		startTime: Schema.optional(Schema.String),
		endTime: Schema.optional(Schema.String),
		preset: Schema.String,
		timeZone: Schema.String,
		refreshVersion: Schema.Number,
	},
	success: AgentWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

export const EvaluatorsArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
})
export type EvaluatorsArgs = typeof EvaluatorsArgs.Type
export const Evaluators = Schema.Array(AiEvaluatorSummary)
export type Evaluators = typeof Evaluators.Type

export const evaluatorsRead = cachedRead({
	operation: "listAiEvaluators",
	idleTtlMs: IdleTtl.agentSessions,
	schema: Evaluators,
	orgId: (args: EvaluatorsArgs) => args.orgId,
	input: ({ startTime, endTime }: EvaluatorsArgs) => ({ data: { startTime, endTime } }),
	load: ({ startTime, endTime }: EvaluatorsArgs) =>
		warehouseRead(
			Effect.map(listAiEvaluators({ data: { startTime, endTime } }), (response) => response.evaluators),
		),
})

/** `/agent-sessions/evals`: every evaluator that scored the window's runs. */
export class ListAiEvaluators extends Query.Service<ListAiEvaluators>()("maple/ListAiEvaluators", {
	args: EvaluatorsArgs,
	success: Evaluators,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(evaluatorsRead.fetcher)
}

/** One evaluator's read: summary (absent with no scores), series, breakdown and latest scores. */
export const EvaluatorDetail = Schema.Struct({
	summary: Schema.optionalKey(AiEvaluatorSummary),
	series: Schema.Array(AiEvaluationBucket),
	breakdown: Schema.Array(AiEvaluationBreakdownRow),
	scores: Schema.Array(AiEvaluationScore),
})
export type EvaluatorDetail = typeof EvaluatorDetail.Type

export const EvaluatorArgs = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	name: Schema.String,
	bucketSeconds: Schema.Number,
	verdict: Schema.optional(Schema.Literal("fail")),
})
export type EvaluatorArgs = typeof EvaluatorArgs.Type

/** The request's inputs, as the request key spells them: everything but the org. */
const dataOf = ({ orgId: _orgId, ...data }: EvaluatorArgs) => data

export const evaluatorRead = cachedRead({
	operation: "getAiEvaluator",
	idleTtlMs: IdleTtl.agentSessions,
	schema: EvaluatorDetail,
	orgId: (args: EvaluatorArgs) => args.orgId,
	input: (args: EvaluatorArgs) => ({ data: dataOf(args) }),
	load: (args: EvaluatorArgs) =>
		warehouseRead(
			Effect.map(getAiEvaluator({ data: dataOf(args) }), (response): EvaluatorDetail => ({
				...(response.summary !== undefined && { summary: response.summary }),
				series: response.series,
				breakdown: response.breakdown,
				scores: response.scores,
			})),
		),
})

/** `/agent-sessions/evals/$name`: one evaluator's verdicts, sources and latest scores. */
export class GetAiEvaluator extends Query.Service<GetAiEvaluator>()("maple/GetAiEvaluator", {
	args: EvaluatorArgs,
	success: EvaluatorDetail,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(evaluatorRead.fetcher)
}
