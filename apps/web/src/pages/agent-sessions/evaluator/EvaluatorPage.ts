// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/agent-sessions/evals/$name`: one evaluator's verdicts, where they come from and its latest scores. */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { VStack } from "@maple/views/kit/Stack"
import { chartBucketSecondsBetween } from "@maple/views/lib/infra-chart-units"
import { Number as Num, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../../route"
import { AgentSessionEvaluatorSearch } from "../../../route/search"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { ToolToolbar } from "../../../kit/ToolToolbar"
import type { TimeWindow } from "../../../data/time-range"
import {
	type EvaluatorArgs,
	type EvaluatorDetail,
	GetAiEvaluator,
	ResolveAgentWindow,
} from "../../../queries/agent-evals"
import { scoresWindow } from "../evals-data"
import {
	AGENT_SESSIONS_CRUMB,
	DEFAULT_AGENT_PRESET,
	EVALS_CRUMB,
	EvalsEmptyState,
	isRefreshing,
	matchRead,
	RefreshAgentSessions,
	reloadSpin,
	resetSearch,
	TableLoading,
	TimeActions,
	TimeMessages,
} from "../Parts"
import { BreakdownTable, hasPassRateTrend, PassRateBars, ScoresTable, SummaryRow } from "./EvaluatorView"

export const EvaluatorProps = nativePageProps({ name: Schema.String, search: AgentSessionEvaluatorSearch })
export type EvaluatorProps = typeof EvaluatorProps.Type
type Search = typeof AgentSessionEvaluatorSearch.Type

export const EvaluatorMessage = UiSchema.TaggedEnum({
	...TimeMessages,
	ClickedRetry: {},
	ToggledFailingOnly: {},
})
export type EvaluatorMessage = typeof EvaluatorMessage.Type

export const CompleteEvaluatorReloadSpin = reloadSpin("agent-evaluator/CompleteReloadSpin", (version) =>
	EvaluatorMessage.CompletedReloadSpin({ version }),
)

/** The evaluator's read for a resolved window: the scores window, its bucket, and "Failing only". */
export const evaluatorArgs = (
	orgId: string,
	name: string,
	search: Search,
	window: TimeWindow,
	nowMs: number,
): EvaluatorArgs => {
	const scores = scoresWindow(window, nowMs, search)
	return {
		orgId,
		startTime: scores.startTime,
		endTime: scores.endTime,
		name,
		// The same bucket the tools pages pick for a window.
		bucketSeconds: chartBucketSecondsBetween(toEpochMs(scores.startTime), toEpochMs(scores.endTime)),
		...(search.failing === true && { verdict: "fail" as const }),
	}
}

const Model = Schema.Struct({
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})

const EvaluatorDef = Html.component({
	name: "AgentEvaluatorPage",
	props: EvaluatorProps,
	model: Model,
	message: EvaluatorMessage,
	queries: {
		window: {
			query: ResolveAgentWindow,
			args: ({ props, model }) => ({
				startTime: props.search.startTime,
				endTime: props.search.endTime,
				preset: props.search.timePreset ?? DEFAULT_AGENT_PRESET,
				timeZone: props.context.timeZone,
				refreshVersion: model.refreshVersion,
			}),
		},
		detail: {
			query: GetAiEvaluator,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? evaluatorArgs(
							props.context.orgId,
							props.name,
							props.search,
							queries.window.value.window,
							queries.window.value.nowMs,
						)
					: undefined,
		},
	},
})

const navigate = (name: string, search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.AgentSessionEvaluator({ name, search })), isReplace: false })

export const EvaluatorPageNoDeps = EvaluatorDef.make({
	init: ($) => $.set({ refreshVersion: 0, isReloading: false }),
	update: {
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshAgentSessions.make({}))
				.run(CompleteEvaluatorReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($) => $.run(RefreshAgentSessions.make({})),
		ToggledFailingOnly: ($) =>
			$.run(
				navigate($.props.name, {
					...$.props.search,
					failing: $.props.search.failing === true ? undefined : true,
				}),
			),
		ClickedResetTimeRange: ($) => $.run(navigate($.props.name, resetSearch($.props.search))),
		PickedTimeRange: ($, { patch }) => $.run(navigate($.props.name, { ...$.props.search, ...patch })),
		RejectedTimeRange: ($) => $.model,
	},
	subscriptions: ($) => [reportBreadcrumbs([AGENT_SESSIONS_CRUMB, EVALS_CRUMB, { label: $.props.name }])],
	view: (h, model) => {
		const { name, search, context } = h.props
		const { detail } = h.queries
		const window = AsyncResult.isSuccess(h.queries.window) ? h.queries.window.value : null
		const isWaiting = isRefreshing(detail)
		const loaded = (data: EvaluatorDetail) =>
			data.summary === undefined || window === null
				? VStack(h, { className: "px-6 py-16" }).children(
						EvalsEmptyState(h, "No scores from this evaluator in this window"),
					)
				: VStack(h, { className: "pb-6" }).children(
						ToolToolbar(h, {
							selects: [],
							isFailingOnly: search.failing === true,
							onToggleFailingOnly: EvaluatorMessage.ToggledFailingOnly(),
							isWaiting,
						}),
						SummaryRow(h, data.summary),
						hasPassRateTrend(data) && PassRateBars(h, data),
						BreakdownTable(h, data.breakdown),
						ScoresTable(h, {
							scores: data.scores,
							isFailingOnly: search.failing === true,
							isWaiting,
							timeZone: context.timeZone,
						}),
					)
		return DashboardPage(
			h,
			{
				title: name,
				actions: TimeActions(h, {
					pickerId: "agent-evaluator-time-range",
					search,
					window: window?.window ?? null,
					isReloading: model.isReloading,
					isFailed: AsyncResult.isFailure(detail),
					onReset: EvaluatorMessage.ClickedResetTimeRange(),
					onReload: EvaluatorMessage.ClickedReload(),
					onPicked: (patch) => EvaluatorMessage.PickedTimeRange({ patch }),
					onRejected: EvaluatorMessage.RejectedTimeRange(),
				}),
				scrollClassName: "p-0",
			},
			[
				matchRead(detail, {
					onEmpty: () => TableLoading(h, 5),
					onFailure: (failure) =>
						h.div.class("p-4").children(
							ErrorState(h, {
								failure,
								title: "Couldn't load this evaluator",
								onRetry: EvaluatorMessage.ClickedRetry(),
							}),
						),
					onData: loaded,
				}),
			],
		)
	},
})

export const evaluatorLayers = [
	ResolveAgentWindow.layer,
	GetAiEvaluator.layer,
	RefreshAgentSessions.layer,
	...appRequestsLayer,
] as const

export const EvaluatorPage = EvaluatorPageNoDeps.pipe(Component.provide(evaluatorLayers))
