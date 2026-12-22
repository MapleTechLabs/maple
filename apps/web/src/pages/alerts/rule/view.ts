/** The rule page's view: loading, unavailable, not found, or the rule's tabs with the silence dialog. */
import * as Policy from "@maple/domain/policy"
import type { Html } from "effect/ui/html"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { ChartSkeleton } from "@maple/views/kit/ChartSkeleton"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { alertsHref, ruleHref } from "../../../kit/alert-links"
import { DashboardPage } from "../../../kit/DashboardPage"
import { DetailTitleSkeleton } from "../../../kit/DetailHeader"
import { LinkTabStrip } from "../../../kit/LinkTabStrip"
import { ResourceNotFound } from "../../../kit/ResourceNotFound"
import { SilenceDialogNoDeps } from "../silence-dialog/SilenceDialog"
import { ruleSilenceScope } from "./actions"
import { RuleActions, RuleTitle } from "./header"
import { HistoryTab } from "./history"
import { RuleMessage as Msg } from "./messages"
import type { RuleModel } from "./model"
import { OverviewTab } from "./overview"
import type { RuleDef } from "./RulePage"
import { type PageState, stateOf } from "./state"

export type ViewH = Parameters<Parameters<typeof RuleDef.view>[0]>[0]
type H = Html.H<Msg>

export const SILENCE_DIALOG_ID = "alert-rule-silence"

const TABS = ["overview", "history"] as const
type Tab = (typeof TABS)[number]
const activeTabOf = (tab: string | undefined): Tab => (tab === "history" ? "history" : "overview")

const TabStrip = (h: H, ruleId: string, search: ViewH["props"]["search"]) => {
	const active = activeTabOf(search.tab)
	return LinkTabStrip(
		h,
		"Rule sections",
		Arr.map(TABS, (tab) => ({
			key: tab,
			// The time range rides along.
			href: ruleHref(ruleId, { ...search, tab }),
			label: tab === "overview" ? "Overview" : "History",
			isCurrent: tab === active,
			isRouteActive: tab === active,
		})),
	)
}

const LoadingBody = (h: H) =>
	h.div
		.class("space-y-6")
		.children(
			Skeleton(h, { className: "h-14 w-full" }),
			h.div
				.class("space-y-4")
				.children(
					Skeleton(h, { className: "h-7 w-40" }),
					h.div.class("h-[300px]").children(ChartSkeleton(h, "area")),
				),
			Skeleton(h, { className: "h-52 w-full" }),
			Skeleton(h, { className: "h-64 w-full" }),
		)

const HistoryLoading = (h: H) =>
	h.div
		.class("space-y-4")
		.children(Skeleton(h, { className: "h-24 w-full" }), Skeleton(h, { className: "h-64 w-full" }))

/** What the session may do; self-hosted mode has no session and holds every permission. */
export const grantsOf = (h: ViewH): ReadonlyArray<Policy.Permission> =>
	!h.props.context.requiresSession
		? Policy.allPermissions
		: AsyncResult.isSuccess(h.queries.grants)
			? (h.queries.grants.value ?? [])
			: []

const Page = (h: ViewH, model: RuleModel, state: PageState) => {
	const rule = state.rule
	if (state.isUnavailable)
		return DashboardPage(h, {}, [
			ErrorState(h, {
				failure: toLoadFailure(
					new globalThis.Error("The alert rules' sync stopped before it answered."),
				),
				title: "Couldn't load the rule",
				onRetry: Msg.ClickedReconnect(),
			}),
		])
	if (state.rules === null)
		return DashboardPage(
			h,
			{
				titleContent: DetailTitleSkeleton(h),
				tabs: TabStrip(h, h.props.ruleId, h.props.search),
			},
			[activeTabOf(h.props.search.tab) === "overview" ? LoadingBody(h) : HistoryLoading(h)],
		)
	if (rule === null)
		return DashboardPage(h, {}, [
			ResourceNotFound(h, {
				title: "Rule not found",
				description: "This alert rule could not be found. It may have been deleted.",
				back: { href: alertsHref({}, "rules"), label: "Back to rules" },
			}),
		])
	const timeZone = h.props.context.timeZone
	const silences = h.queries.silences
	return DashboardPage(
		h,
		{
			titleContent: RuleTitle(h, {
				rule,
				incidents: state.incidents,
				silences: AsyncResult.isFailure(silences)
					? null
					: AsyncResult.isSuccess(silences)
						? silences.value
						: [],
				nowMs: model.nowMs,
				timeZone,
			}),
			actions: RuleActions(h, {
				rule,
				search: h.props.search,
				window: state.window,
				timeZone,
				isReloading: model.isReloading,
				grants: grantsOf(h),
			}),
			tabs: TabStrip(h, rule.id, h.props.search),
		},
		[
			activeTabOf(h.props.search.tab) === "overview"
				? OverviewTab(h, model, state, rule)
				: state.incidentRows === null
					? HistoryLoading(h)
					: HistoryTab(h, model, rule, state.incidents, timeZone),
		],
	)
}

export const RulePageView = (h: ViewH, model: RuleModel) => {
	const state = stateOf({ props: h.props, queries: h.queries })
	const rule = state.rule
	return h.div.class("contents").children(
		Page(h, model, state),
		rule !== null &&
			SilenceDialogNoDeps(h, {
				key: `${SILENCE_DIALOG_ID}-${model.silenceOpening}`,
				props: {
					id: SILENCE_DIALOG_ID,
					open: model.silenceOpen,
					scope: ruleSilenceScope(rule),
					timeZone: h.props.context.timeZone,
					nowMs: model.nowMs,
				},
				onEmit: (event) =>
					event._tag === "Closed"
						? Msg.ClosedSilence()
						: event._tag === "Created"
							? Msg.CreatedSilence({ silence: event.silence })
							: Msg.FailedSilence({ message: event.message }),
			}),
	)
}
