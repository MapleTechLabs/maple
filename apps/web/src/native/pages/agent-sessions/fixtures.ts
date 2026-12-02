// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The agent sessions pages on fixture data, for their tests and lab entries: no API, no writes. */
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Layer, Option, Schema, Stream } from "effect"
import { EVALS_NOW_MS, EVALS_WINDOW } from "../../../lab/agent-evals-fixture"
import { appRequestsLayer, Navigate, PinNamespace, ShowToast } from "../../app-requests"
import { DESKTOP_MEDIA, fixtureNativeContext } from "../../context"
import { Outbox } from "../../outbox"
import {
	type EvaluatorArgs,
	type EvaluatorDetail,
	type Evaluators,
	type EvaluatorsArgs,
	GetAiEvaluator,
	ListAiEvaluators,
	ResolveAgentWindow,
} from "../../queries/agent-evals"
import {
	type Breakdowns,
	type Facets,
	type FacetsArgs,
	GetAgentFacets,
	GetAiToolBreakdowns,
	GetAiToolSeries,
	GetAiToolTotals,
	ReadAgentPresence,
	type SelectionArgs,
	type SeriesArgs,
	type ToolSeries,
	type TotalsResult,
} from "../../queries/agent-tools"
import { LoadChartRuntime, ReadThemeColors } from "../../queries/chart-env"
import {
	type DetailArgs,
	type ErrorDetail,
	type ErrorsArgs,
	GetAiToolCurrentTotals,
	GetAiToolErrorDetail,
	GetAiToolErrors,
	GetAiToolErrorSamples,
	GetAiToolSessions,
	type SamplesArgs,
	type SamplesPage,
	type SessionsArgs,
	type ToolErrors,
	type ToolSessions,
} from "../../queries/agent-tool"
import type { SignalPresences } from "@maple/views/data/signal-presence"
import { resolveWindow } from "../../../data/time-range"
import type { DetectedModel } from "../../../page/agent-sessions/kit/detected-models"
import type { SessionsPage } from "../../../page/agent-sessions/list/model"
import {
	type DetailsArgs,
	DetectAgentModels,
	type DistributionsArgs,
	GetAiSessionDetails,
	GetAiSessionsDistributions,
	ListAiSessions,
	ResolveAgentSessionsWindow,
	type SessionsListArgs,
} from "../../queries/agent-sessions-list"
import type { Distributions } from "../../../page/agent-sessions/list/model"
import type { AiSessionDetailsItem } from "@maple/domain/http"
import { RefreshAgentSessions } from "./Parts"

/** One read's answer for its args; `Effect.never` is a read still out. */
export type Answer<Args, A> = (args: Args) => Effect.Effect<A, LoadFailure>

export type AgentAnswers = Readonly<{
	evaluators?: Answer<EvaluatorsArgs, Evaluators> | undefined
	evaluator?: Answer<EvaluatorArgs, EvaluatorDetail> | undefined
	toolSeries?: Answer<SeriesArgs, ToolSeries> | undefined
	toolTotals?: Answer<SelectionArgs, TotalsResult> | undefined
	toolBreakdowns?: Answer<SelectionArgs, Breakdowns> | undefined
	facets?: Answer<FacetsArgs, Facets> | undefined
	presence?: Answer<{ orgId: string }, SignalPresences> | undefined
	toolCurrentTotals?: Answer<SelectionArgs, TotalsResult> | undefined
	toolErrors?: Answer<ErrorsArgs, ToolErrors> | undefined
	toolSessions?: Answer<SessionsArgs, ToolSessions> | undefined
	errorDetail?: Answer<DetailArgs, ErrorDetail> | undefined
	errorSamples?: Answer<SamplesArgs, SamplesPage> | undefined
	/** The sessions list's pages; `offset` is none for the first. */
	sessions?:
		| ((args: SessionsListArgs, offset: number | undefined) => Effect.Effect<SessionsPage, LoadFailure>)
		| undefined
	details?: ((args: DetailsArgs) => Effect.Effect<ReadonlyArray<AiSessionDetailsItem>>) | undefined
	distributions?: Answer<DistributionsArgs, Distributions> | undefined
	/** The model catalog's answer for a model set; absent keeps it unanswered. */
	detect?: ((models: ReadonlyArray<string>) => ReadonlyArray<DetectedModel>) | undefined
	/** The chart chunk and theme colours have loaded; absent keeps them loading. */
	isChartReady?: boolean | undefined
}>

const pending = () => Effect.never

/** The URL's own range when it names one, the fixture week otherwise. */
const fixtureWindow = ResolveAgentWindow.toLayer(({ startTime, endTime }) =>
	Effect.succeed({
		window: startTime !== undefined && endTime !== undefined ? { startTime, endTime } : EVALS_WINDOW,
		nowMs: EVALS_NOW_MS,
	}),
)

/** The list's week at the fixture clock, in the page's zone. */
const fixtureListWindow = ResolveAgentSessionsWindow.toLayer(({ timeZone }) =>
	Effect.succeed({
		window: resolveWindow({ preset: "7d", snap: false, timeZone }, EVALS_NOW_MS),
		tabWindow: resolveWindow({ preset: "7d", snap: true, timeZone }, EVALS_NOW_MS),
		nowMs: EVALS_NOW_MS,
	}),
)

const decodeModels = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

const listData = (answers: AgentAnswers) =>
	Layer.mergeAll(
		fixtureListWindow,
		ListAiSessions.toLayer((args, offset) =>
			answers.sessions === undefined
				? Effect.never
				: answers.sessions(args, Option.getOrUndefined(offset)),
		),
		GetAiSessionDetails.toLayer((args) =>
			answers.details === undefined ? Effect.never : answers.details(args),
		),
		GetAiSessionsDistributions.toLayer(answers.distributions ?? pending),
		DetectAgentModels.toLayer(({ key }) =>
			answers.detect === undefined
				? Effect.never
				: Effect.succeed(answers.detect(Option.getOrElse(decodeModels(key), () => []))),
		),
	)

const agentData = (answers: AgentAnswers) =>
	Layer.mergeAll(
		listData(answers),
		fixtureWindow,
		ListAiEvaluators.toLayer(answers.evaluators ?? pending),
		GetAiEvaluator.toLayer(answers.evaluator ?? pending),
		GetAiToolSeries.toLayer(answers.toolSeries ?? pending),
		GetAiToolTotals.toLayer(answers.toolTotals ?? pending),
		GetAiToolBreakdowns.toLayer(answers.toolBreakdowns ?? pending),
		GetAgentFacets.toLayer(answers.facets ?? pending),
		ReadAgentPresence.toLayer(answers.presence ?? pending),
		GetAiToolCurrentTotals.toLayer(answers.toolCurrentTotals ?? pending),
		GetAiToolErrors.toLayer(answers.toolErrors ?? pending),
		GetAiToolSessions.toLayer(answers.toolSessions ?? pending),
		GetAiToolErrorDetail.toLayer(answers.errorDetail ?? pending),
		GetAiToolErrorSamples.toLayer(answers.errorSamples ?? pending),
		LoadChartRuntime.toLayer(() => (answers.isChartReady === true ? Effect.succeed({}) : Effect.never)),
		ReadThemeColors.toLayer(() => (answers.isChartReady === true ? Stream.make({}) : Stream.never)),
		RefreshAgentSessions.toLayer(() => Effect.void),
	)

/** Every app request dropped: no root to answer them. */
const silentRequests = Layer.mergeAll(
	ShowToast.toLayer(() => Effect.void),
	Navigate.toLayer(() => Effect.void),
	PinNamespace.toLayer(() => Effect.void),
	Outbox.silent,
)

/** Every service an agent sessions page needs, app requests dropped. */
export const agentFixtureLayer = (answers: AgentAnswers) => Layer.mergeAll(agentData(answers), silentRequests)

/** The pages' reads with the real app requests, for the shell lab's island. */
export const agentIslandLayers = (answers: AgentAnswers) => [agentData(answers), ...appRequestsLayer] as const

/** An agent sessions page's props in `orgId` at UTC, on a desktop viewport, in the `llmEvals` rollout. */
export const agentFixtureContext = (orgId: string) => ({
	context: { ...fixtureNativeContext({ orgId, timeZone: "UTC" }), hasLlmEvals: true },
	media: DESKTOP_MEDIA,
})
