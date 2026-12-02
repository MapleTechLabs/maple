// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AppRoute, hrefOf } from "../../../route"
import { tabOf } from "./issue-data"
import type { IssueMessage } from "./messages"
import type { IssueView } from "./view-context"
import { HeaderActions, IssueTabs } from "./view-header"
import { StatRail, StatRailItemSkeleton } from "../../kit/StatRail"
import { IssueField } from "./view-overview"
import { stripClass } from "@maple/views/ui/rule.helpers"
import { Strip } from "@maple/views/kit/Rule"
import { Array as Arr } from "effect"
import type { Html } from "@effect/ui/html"
import { DashboardPage, type RailSheets } from "../../kit/DashboardPage"
import { ResourceNotFound } from "../../kit/ResourceNotFound"
import { DetailRailGroup, DetailRailRow } from "@maple/views/kit/DetailRail"
import { Panel, PanelChartBody, PanelHeader } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonBlock, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"

type H = Html.H<IssueMessage>

const titleSkeleton = (h: H) =>
	h.div
		.class("min-w-0 space-y-2.5")
		.children(
			Skeleton(h, { className: "h-3 w-32" }),
			Skeleton(h, { className: "h-7 w-[min(28rem,80%)]" }),
			HStack(h, { gap: "2" }).children(
				Skeleton(h, { className: "h-5 w-16 rounded-full" }),
				Skeleton(h, { className: "h-5 w-24 rounded-full" }),
			),
		)

const overviewSkeleton = (h: H) =>
	VStack(h, { gap: "4" }).children(
		Panel(h, { className: "shrink-0 overflow-hidden" }).children(
			PanelHeader(h, { title: "What broke" }),
			VStack(h, { gap: "4", className: "p-4" }).children(
				VStack(h, { gap: "2" }).children(
					Skeleton(h, { className: "h-4 w-full" }),
					Skeleton(h, { className: "h-4 w-3/5" }),
				),
				IssueField(h, "Raised at", [Skeleton(h, { className: "h-4 w-[min(24rem,70%)]" })]),
			),
		),
		Panel(h, { className: "shrink-0 overflow-hidden" }).children(
			StatRail(h, { columns: 4, isFlush: true, isBusy: true }).children(
				Arr.map([0, 1, 2, 3], () => StatRailItemSkeleton(h)),
			),
			PanelChartBody(h).children(
				Skeleton(h, { className: "mb-2 h-3 w-28" }),
				SkeletonBlock(h, { height: "44" }),
			),
		),
		Panel(h, { className: "shrink-0 overflow-hidden" }).children(
			h.div(
				Arr.map([0, 1], (lane) =>
					HStack(h, { gap: "3", justify: "between", className: stripClass("row", "py-3") })
						.key(String(lane))
						.children(
							HStack(h, { gap: "3", className: "min-w-0 flex-1" }).children(
								Skeleton(h, { className: "size-8 rounded-md" }),
								VStack(h, { gap: "1.5", className: "min-w-0 flex-1" }).children(
									Skeleton(h, { className: "h-4 w-48" }),
									Skeleton(h, { className: "h-3 w-3/4" }),
								),
							),
							Skeleton(h, { className: "h-7 w-32" }),
						),
				),
			),
			Strip(h, { kind: "foot" }).children(Skeleton(h, { className: "h-3 w-28" })),
		),
	)

const listSkeleton = (h: H) =>
	VStack(h, { as: "section", className: "shrink-0 gap-3.5" }).children(
		Skeleton(h, { className: "h-5 w-40" }),
		SkeletonList(h, { rows: 6, rowClassName: "h-11 rounded-lg", className: "gap-2.5" }),
	)

const railRow = (h: H, label: string, width: string) =>
	DetailRailRow(h, { label }).children(Skeleton(h, { className: `h-4 ${width}` }))

const railSkeleton = (h: H) =>
	VStack(h).children(
		DetailRailGroup(h, "Details").children(
			railRow(h, "Status", "w-24"),
			railRow(h, "Severity", "w-16"),
			railRow(h, "Priority", "w-20"),
			railRow(h, "Assignee", "w-24"),
		),
		DetailRailGroup(h, "Scope").children(
			railRow(h, "Service", "w-28"),
			railRow(h, "Environment", "w-20"),
			railRow(h, "Issue ID", "w-16"),
		),
	)

/** The page's frame while the issue loads: real labels, tabs and controls; skeleton values. */
export const IssueSkeleton = (h: H, view: IssueView, rails: RailSheets<IssueMessage>) => {
	const tab = tabOf(view.search)
	return DashboardPage(
		h,
		{
			titleContent: titleSkeleton(h),
			actions: HeaderActions(h, view, null),
			tabs: IssueTabs(h, view.issueId, view.search, { active: tab, showOccurrences: true }),
			rightPanel: railSkeleton(h),
			rails,
		},
		[tab === "overview" ? overviewSkeleton(h) : listSkeleton(h)],
	)
}

export const IssueNotFound = (h: H) =>
	DashboardPage(h, {}, [
		ResourceNotFound(h, {
			title: "Issue not found",
			back: { href: hrefOf(AppRoute.Errors({ search: {} })), label: "Back to errors" },
		}),
	])
