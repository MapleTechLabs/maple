// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What every agent sessions page draws around its body: the time controls, the tabs, the quiet states. */
import { Command } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { formatNumber } from "@maple/ui/lib/format"
import { RELOAD_SPIN } from "@maple/views/data/timing.helpers"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { TimeWindow } from "../../../data/time-range"
import { PRESET_VALUES } from "../../../page/kit/time-range-picker"
import { DEFAULT_TOOL_PRESET } from "../../kit/tools/model"
import { AppRoute, hrefOf } from "../../../route"
import { LinkTabStrip } from "../../kit/LinkTabStrip"
import { TimeControls } from "../../kit/TimeControls"
import { TimeRangePicker, TimeSearchPatch } from "../../kit/TimeRangePicker"
import { AgentSessionsTag } from "../../queries/agent-evals"

/** The trail's first crumb on every agent sessions page. */
export const AGENT_SESSIONS_CRUMB = { label: "Agent sessions", href: "/agent-sessions" }
/** The Evals tab, above an evaluator. */
export const EVALS_CRUMB = { label: "Evals", href: "/agent-sessions/evals" }

/** The window every agent sessions page opens on. */
export const DEFAULT_AGENT_PRESET = DEFAULT_TOOL_PRESET

export type TimeSearch = Readonly<{
	startTime?: string | undefined
	endTime?: string | undefined
	timePreset?: string | undefined
}>

/** The header's time controls, on every agent sessions page. */
export const TimeMessages = {
	ClickedReload: {},
	CompletedReloadSpin: { version: Schema.Number },
	ClickedResetTimeRange: {},
	PickedTimeRange: { patch: TimeSearchPatch },
	/** A range wider than the picker allows: dropped, as the Foldkit frame dropped it. */
	RejectedTimeRange: {},
} as const

/** How long Reload shows its spinner, answered with the page's own message. */
export const reloadSpin = <M>(name: string, toMessage: (version: number) => M) =>
	Command.make(name, { args: { version: Schema.Number } }, ({ version }) =>
		Effect.as(Effect.sleep(RELOAD_SPIN), toMessage(version)),
	)

/** Try again and Reload: every agent sessions read refetches. */
export class RefreshAgentSessions extends Command.Service<RefreshAgentSessions>()("agent-sessions/Refresh", {
	invalidates: () => [AgentSessionsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** The search a reset to the default window writes. */
export const resetSearch = <S extends TimeSearch>(search: S): S => ({
	...search,
	startTime: undefined,
	endTime: undefined,
	timePreset: DEFAULT_AGENT_PRESET,
})

export type TimeActionsOptions<M> = Readonly<{
	/** The picker's id, as the Foldkit frame named it. */
	pickerId: string
	search: TimeSearch
	window: TimeWindow | null
	isReloading: boolean
	/** True while the page's failure card shows, so its Try again is the only retry. */
	isFailed: boolean
	onReset: M
	onReload: M
	onPicked: (patch: TimeSearchPatch) => M
	onRejected: M
}>

/** The header's right side: the picker, the reset for a custom range, and Reload. */
export const TimeActions = <M>(h: Html.H<M>, options: TimeActionsOptions<M>) =>
	TimeControls(h, {
		isReloadHidden: options.isFailed,
		search: options.search,
		defaultPreset: DEFAULT_AGENT_PRESET,
		window: options.window,
		onReset: options.onReset,
		onReload: options.onReload,
		isReloading: options.isReloading,
		trigger: (label) =>
			TimeRangePicker(h, {
				props: {
					id: options.pickerId,
					label,
					selectedPreset:
						options.search.timePreset ??
						(options.search.startTime === undefined ? DEFAULT_AGENT_PRESET : undefined),
					presets: PRESET_VALUES,
				},
				onEmit: {
					PickedRange: ({ patch }) => options.onPicked(patch),
					RejectedRange: () => options.onRejected,
				},
			}),
	})

export type AgentSessionsTab = "sessions" | "tools" | "evals"

/** Only the window travels between the tabs. */
const pickWindow = (search: TimeSearch | undefined): TimeSearch =>
	search === undefined
		? {}
		: { startTime: search.startTime, endTime: search.endTime, timePreset: search.timePreset }

const countOf = (count: number | undefined): string | undefined =>
	count === undefined ? undefined : formatNumber(count)

/** Sessions, Tools and (in the `llmEvals` rollout) Evals, as links that carry the window. */
export const AgentSessionsTabs = <M>(
	h: Html.H<M>,
	options: Readonly<{
		active: AgentSessionsTab
		search?: TimeSearch | undefined
		counts?: Readonly<{ sessions?: number | undefined; tools?: number | undefined }> | undefined
		/** `false` off the agent sessions routes (a lab): the router marks no link active. */
		isOnRoute?: boolean | undefined
		hasEvals?: boolean | undefined
	}>,
) => {
	const isOnRoute = options.isOnRoute ?? true
	const tab = (key: AgentSessionsTab) => ({
		isCurrent: options.active === key,
		isRouteActive: isOnRoute && options.active === key,
	})
	return LinkTabStrip(h, "Agent sessions views", [
		{
			key: "sessions",
			href: hrefOf(AppRoute.AgentSessions({ search: {} })),
			label: "Sessions",
			icon: "LayersIcon",
			count: countOf(options.counts?.sessions),
			...tab("sessions"),
		},
		{
			key: "tools",
			href: hrefOf(AppRoute.AgentSessionTools({ search: pickWindow(options.search) })),
			label: "Tools",
			icon: "GearIcon",
			count: countOf(options.counts?.tools),
			...tab("tools"),
		},
		...(options.hasEvals === true
			? [
					{
						key: "evals",
						href: hrefOf(AppRoute.AgentSessionEvals({ search: pickWindow(options.search) })),
						label: "Evals",
						icon: "CircleCheckIcon" as const,
						...tab("evals"),
					},
				]
			: []),
	])
}

/** No scores in the window, and how they arrive. */
export const EvalsEmptyState = <M>(h: Html.H<M>, title: string) =>
	Empty(h).children(
		EmptyHeader(h).children(
			EmptyTitle(h).children(title),
			EmptyDescription(h).children(
				"Send scores as OpenTelemetry ",
				InlineCode(h).children("gen_ai.evaluation.result"),
				" events (a log record or span event on the graded span).",
			),
		),
	)

/** A table page's body while its read is out: `rows` skeleton rows at the table's row height. */
export const TableLoading = <M>(h: Html.H<M>, rows: number) =>
	h.div
		.class("px-6 pt-5")
		.children(SkeletonList(h, { rows, rowClassName: "h-[38px]", className: "gap-1.5 py-3" }))

/** A read's result as the Foldkit pages' `AsyncData` read it: none yet, failed, or its value. */
export const matchRead = <A, B>(
	result: AsyncResult.AsyncResult<A, LoadFailure>,
	cases: Readonly<{ onEmpty: () => B; onFailure: (failure: LoadFailure) => B; onData: (value: A) => B }>,
): B =>
	AsyncResult.matchWithError(result, {
		onInitial: cases.onEmpty,
		onError: cases.onFailure,
		onDefect: (defect) => cases.onFailure(toLoadFailure(defect)),
		onSuccess: ({ value }) => cases.onData(value),
	})

/** A loaded read fetching again (a Reload, a new window): its rows dim until the answer lands. */
export const isRefreshing = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	result.waiting && AsyncResult.isSuccess(result)
