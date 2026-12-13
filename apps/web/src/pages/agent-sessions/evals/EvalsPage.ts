// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/agent-sessions/evals`: every evaluator that scored the window's agent runs. Search changes arrive as props. */
import { Component, UiSchema } from "effect/ui"
import { Html } from "effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { VStack } from "@maple/views/kit/Stack"
import { Number as Num, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AgentSessionEvalsSearch } from "../../../route/search"
import { AppRoute, hrefOf } from "../../../route"
import { appRequestsLayer, Navigate } from "../../../app-requests"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { ListAiEvaluators, ResolveAgentWindow } from "../../../queries/agent-evals"
import { scoresWindow } from "../evals-data"
import {
	AgentSessionsTabs,
	DEFAULT_AGENT_PRESET,
	isRefreshing,
	matchRead,
	RefreshAgentSessions,
	reloadSpin,
	resetSearch,
	TableLoading,
	TimeActions,
	TimeMessages,
	EvalsEmptyState,
} from "../Parts"
import { EvaluatorsTable } from "./EvalsView"

export const EvalsProps = nativePageProps({ search: AgentSessionEvalsSearch })
export type EvalsProps = typeof EvalsProps.Type
type Search = typeof AgentSessionEvalsSearch.Type

export const EvalsMessage = UiSchema.TaggedEnum({ ...TimeMessages, ClickedRetry: {} })
export type EvalsMessage = typeof EvalsMessage.Type

export const CompleteEvalsReloadSpin = reloadSpin("agent-evals/CompleteReloadSpin", (version) =>
	EvalsMessage.CompletedReloadSpin({ version }),
)

const Model = Schema.Struct({
	/** Reload's count: the window re-reads up to now on each. */
	refreshVersion: Schema.Number,
	isReloading: Schema.Boolean,
})

const navigate = (search: Search) =>
	Navigate.make({ url: hrefOf(AppRoute.AgentSessionEvals({ search })), isReplace: false })

const EvalsDef = Html.component({
	name: "AgentEvalsPage",
	props: EvalsProps,
	model: Model,
	message: EvalsMessage,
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
		evaluators: {
			query: ListAiEvaluators,
			args: ({ props, queries }) =>
				AsyncResult.isSuccess(queries.window)
					? {
							orgId: props.context.orgId,
							...scoresWindow(
								queries.window.value.window,
								queries.window.value.nowMs,
								props.search,
							),
						}
					: undefined,
		},
	},
})

export const EvalsPageNoDeps = EvalsDef.make({
	init: ($) => $.set({ refreshVersion: 0, isReloading: false }),
	update: {
		// The window re-reads up to now; a window that cannot move (a custom range) refetches its read.
		ClickedReload: ($) => {
			const refreshVersion = Num.increment($.model.refreshVersion)
			return $.evolve({ refreshVersion, isReloading: true })
				.run(RefreshAgentSessions.make({}))
				.run(CompleteEvalsReloadSpin.make({ version: refreshVersion }))
		},
		CompletedReloadSpin: ($, { version }) =>
			version === $.model.refreshVersion ? $.evolve({ isReloading: false }) : $.model,
		ClickedRetry: ($) => $.run(RefreshAgentSessions.make({})),
		ClickedResetTimeRange: ($) => $.run(navigate(resetSearch($.props.search))),
		PickedTimeRange: ($, { patch }) => $.run(navigate({ ...$.props.search, ...patch })),
		RejectedTimeRange: ($) => $.model,
	},
	view: (h, model) => {
		const { search, context } = h.props
		const { evaluators } = h.queries
		const window = AsyncResult.isSuccess(h.queries.window) ? h.queries.window.value : null
		return DashboardPage(
			h,
			{
				title: "Agent sessions",
				actions: TimeActions(h, {
					pickerId: "agent-evals-time-range",
					search,
					window: window?.window ?? null,
					isReloading: model.isReloading,
					isFailed: AsyncResult.isFailure(evaluators),
					onReset: EvalsMessage.ClickedResetTimeRange(),
					onReload: EvalsMessage.ClickedReload(),
					onPicked: (patch) => EvalsMessage.PickedTimeRange({ patch }),
					onRejected: EvalsMessage.RejectedTimeRange(),
				}),
				tabs: AgentSessionsTabs(h, { active: "evals", search, hasEvals: true }),
				scrollClassName: "p-0",
			},
			[
				matchRead(evaluators, {
					onEmpty: () => TableLoading(h, 4),
					onFailure: (failure) =>
						h.div.class("p-4").children(
							ErrorState(h, {
								failure,
								title: "Couldn't load evaluators",
								onRetry: EvalsMessage.ClickedRetry(),
							}),
						),
					onData: (rows) =>
						rows.length === 0
							? VStack(h, { className: "px-6 py-16" }).children(
									EvalsEmptyState(h, "No eval scores in this window"),
								)
							: EvaluatorsTable(h, {
									rows,
									search,
									nowMs: window?.nowMs ?? 0,
									timeZone: context.timeZone,
									isWaiting: isRefreshing(evaluators),
								}),
				}),
			],
		)
	},
})

export const evalsLayers = [
	ResolveAgentWindow.layer,
	ListAiEvaluators.layer,
	RefreshAgentSessions.layer,
	...appRequestsLayer,
] as const

export const EvalsPage = EvalsPageNoDeps.pipe(Component.provide(evalsLayers))
