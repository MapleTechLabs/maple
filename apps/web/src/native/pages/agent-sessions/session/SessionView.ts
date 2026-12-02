// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The session page's frame per state, and the loaded page: header, load indicator and the views. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { resolveWindow } from "@maple/agent-sessions"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { AsyncResult } from "effect/reactivity"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { type SessionData, viewOf } from "./data"
import { FailureBody, LoadIndicator, LoadingBody, NotFoundBody } from "./Frames"
import {
	SessionMessage as Msg,
	type SessionModel,
	type SessionProps,
	SESSION_VIEWS,
	type SessionView,
} from "./messages"
import { SessionHeader } from "./SessionHeader"
import { ControlBar } from "./Toolbar"
import type { SessionQueries } from "./SessionPage"
import { dataOf } from "./SessionPage"
import { ViewPanel } from "./Panels"

type H = Html.H<Msg>

export type SessionCtx = Readonly<{
	model: SessionModel
	props: SessionProps
	queries: SessionQueries
	data: SessionData
}>

/** The id base of this page's Tabs. */
const TABS_ID_BASE = 58
const TAB_LABELS = ["Overview", "Traces", "Flow", "Transcript"]
const TAB_ICONS = {
	overview: "GridIcon",
	trace: "ChartBarHorizontalIcon",
	flow: "NetworkNodesIcon",
	transcript: "TranscriptIcon",
} as const

const isTabIcon = (value: string): value is keyof typeof TAB_ICONS => value in TAB_ICONS

/** The session views under their tabs; the lab draws them outside the page frame. */
export const SessionViews = (h: H, ctx: SessionCtx) => {
	const view: SessionView = viewOf(ctx.props.search.view)
	return VStack(h, { className: "min-h-64 shrink-0 grow" }).children(
		TabsView(h, {
			key: "agent-session-views",
			idBase: TABS_ID_BASE,
			values: SESSION_VIEWS,
			selected: view,
			onSelect: (value) => Msg.PickedView({ view: value }),
			variant: "underline",
			labels: TAB_LABELS,
			className: "flex grow flex-col gap-0",
			// A phone scrolls the tabs sideways rather than cut the last one off.
			listClassName: "min-w-0 max-w-full shrink-0 overflow-x-auto [scrollbar-width:none]",
			panelClassName:
				view === "flow" ? "flex flex-[1_1_auto] flex-col" : "flex flex-[1_1_auto] flex-col pb-4",
			tabContent: (value, label) => [
				Icon(h, isTabIcon(value) ? TAB_ICONS[value] : "GridIcon", { size: 14 }),
				label,
			],
			wrapList: (list: View.Content<Msg>) => ControlBar(h, ctx.model, view, list),
			hasPanel: (value) => value === view,
			panel: (value) => (value === view ? ViewPanel(h, ctx, view) : undefined),
		}),
	)
}

const LoadedPage = (h: H, ctx: SessionCtx) => {
	const { progress, summary } = ctx.data
	const clock = ctx.queries.clock
	const totals = ctx.queries.totals
	return DashboardPage(
		h,
		{
			titleContent: SessionHeader(h, {
				sessionId: ctx.props.sessionId,
				summary,
				nowMs: AsyncResult.isSuccess(clock) ? clock.value.nowMs : 0,
				timeZone: ctx.props.context.timeZone,
				copyStatus: ctx.model.copy.status,
				onCopy: (text) => Msg.ClickedCopyId({ text }),
			}),
			actions:
				progress !== undefined && progress.phase !== "complete"
					? LoadIndicator(h, {
							progress,
							totals: AsyncResult.isSuccess(totals) ? totals.value : undefined,
							onRetry: Msg.ClickedRetryLoad(),
						})
					: undefined,
			scrollClassName: "overflow-x-hidden py-0 pr-6",
		},
		[SessionViews(h, ctx)],
	)
}

export const SessionPageView = (
	h: H,
	options: Readonly<{ model: SessionModel; props: SessionProps; queries: SessionQueries }>,
) => {
	const { props, queries } = options
	const first = queries.first
	if (AsyncResult.isSuccess(first)) {
		if (first.value.data.length === 0) {
			const isWindowed = resolveWindow(props.search.t, props.search.end) !== undefined
			return DashboardPage(h, {}, [NotFoundBody(h, props.sessionId, isWindowed)])
		}
		const data = dataOf(queries, options.model)
		if (data !== undefined) return LoadedPage(h, { ...options, data })
	}
	return AsyncResult.matchWithError(first, {
		onInitial: () =>
			DashboardPage(h, { titleContent: DetailTitleSkeleton(h), fill: true }, [LoadingBody(h)]),
		onError: (failure) => DashboardPage(h, {}, [FailureBody(h, failure)]),
		onDefect: (defect) => DashboardPage(h, {}, [FailureBody(h, toLoadFailure(defect))]),
		onSuccess: () =>
			DashboardPage(h, { titleContent: DetailTitleSkeleton(h), fill: true }, [LoadingBody(h)]),
	})
}
