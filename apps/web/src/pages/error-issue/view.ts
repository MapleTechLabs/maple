/** The loaded error issue page: its header, the tab's body, the rail and the dialogs. */
import type { ErrorIssueDetailResponse } from "@maple/domain/http"
import { Mount } from "effect/ui"
import type { Html } from "effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { AlertAction, Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Panel, PanelChartBody, PanelHeader } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonBlock } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { TextLink } from "@maple/views/kit/TextLink"
import { Number as Num, Array as Arr, Stream } from "effect"
import { AsyncResult } from "effect/reactivity"
import { AppRoute, hrefOf } from "../../route"
import { DashboardPage, type RailSheets } from "../../kit/DashboardPage"
import { GatedControl } from "../../kit/GatedControl"
import { AttachDialog, type GithubState } from "./AttachDialog"
import { chartWindowOf, occurrenceMarkersOf, tabOf, windowLabel, windowSearchOf } from "./issue-data"
import { IssueMessage } from "./messages"
import { CommentComposer, IssueTimeline } from "./view-activity"
import { affectedUserHref } from "./view-affected-users"
import { GetItFixedPanel } from "./view-agent-handoff"
import { RelatedAnomaliesSection } from "./view-anomalies"
import { chartCaption, formatBucket, occurrenceChart, occurrencePointsOf, signalOf } from "./view-chart"
import {
	canRunInvestigations,
	canTriage,
	clockOf,
	escalationsOf,
	eventCountOf,
	type IssueView,
	latestVerificationOf,
	linkedInvestigationOf,
	pullRequestsOf,
} from "./view-context"
import { GroupingTab } from "./view-grouping"
import { HeaderActions, HeaderTitle, IssueTabs } from "./view-header"
import { OccurrenceSetupFoot } from "./view-occurrence-setup"
import { ExceptionPanel, IssueStats } from "./view-overview"
import { AlertSourceCard, AttachNudge, BodySection, PullRequestsPanel } from "./view-panels"
import { IssueSidebar } from "./view-sidebar"
import { IncidentsTable, occurrenceColumnsOf, OccurrencesTable } from "./view-tables"
import { VerificationCard } from "./view-verification"

type H = Html.H<IssueMessage>
type Detail = ErrorIssueDetailResponse

/** The rail is in the DOM (inline, or in its sheet below `lg`): its attach dialog reads GitHub. */
export const MountRightRail = Mount.makeStream("MountErrorIssueRightRail", {}, () =>
	Stream.make(IssueMessage.MountedRightRail()),
)

/** States where somebody has taken the issue on, so a missing pull request is worth pointing at. */
const AWAITING_FIX_STATES = new Set(["in_progress", "in_review"])
const LATEST_OCCURRENCES = 5

const LatestOccurrences = (h: H, view: IssueView, detail: Detail) => {
	if (detail.sampleTraces.length === 0) return []
	const latest = Arr.take(detail.sampleTraces, LATEST_OCCURRENCES)
	return [
		Panel(h, { className: "shrink-0 overflow-hidden" }).children(
			PanelHeader(h, {
				title: "Latest occurrences",
				action:
					detail.sampleTraces.length <= LATEST_OCCURRENCES
						? undefined
						: TextLink(h, {
								href: hrefOf(
									AppRoute.ErrorIssue({
										issueId: view.issueId,
										search: { ...view.search, tab: "occurrences" },
									}),
								),
								tone: "muted",
								size: "xs",
							}).children(`All ${detail.sampleTraces.length} samples`),
			}),
			OccurrencesTable(h, latest, clockOf(view), {
				columns: occurrenceColumnsOf(latest),
				userHref: (userId) => affectedUserHref(userId, view.search),
			}),
			OccurrenceSetupFoot(h, detail),
		),
	]
}

/** Incidents the API lists at most, whatever the window. */
const INCIDENTS_LIMIT = 50

const IncidentsPanel = (h: H, view: IssueView, detail: Detail) =>
	Panel(h, { className: "shrink-0 overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Incidents",
			scope:
				detail.incidents.length === 0
					? undefined
					: Typography(h, { size: "2xs", tone: "muted", numeric: true }).children(
							detail.incidents.length >= INCIDENTS_LIMIT
								? `latest ${INCIDENTS_LIMIT}`
								: `${detail.incidents.length} opened`,
						),
		}),
		detail.incidents.length === 0
			? h.p
					.class("px-4 py-3 text-xs text-muted-foreground")
					.children(
						"None yet. An incident opens when the error is first seen or comes back after a fix.",
					)
			: IncidentsTable(h, detail.incidents, clockOf(view)),
	)

/** A merged issue says where its occurrences go now, and offers to split it back out. */
const MergedNotice = (h: H, view: IssueView, issue: Detail["issue"]) =>
	issue.mergedIntoIssueId === null
		? []
		: [
				Alert(h, { variant: "info", size: "sm", role: "status" }).children(
					AlertTitle(h).children("Merged into another issue"),
					AlertDescription(h).children(
						h.span.children(
							"New occurrences of this error land on ",
							TextLink(h, {
								href: hrefOf(
									AppRoute.ErrorIssue({
										issueId: issue.mergedIntoIssueId,
										search: windowSearchOf(view.search),
									}),
								),
								tone: "primary",
							}).children("the issue it was merged into"),
							canTriage(view) ? ". Unmerge it to track it on its own again." : ".",
						),
					),
					// Unmerging is triage: a viewer without it sees Unmerge locked with who can.
					AlertAction(h).children(
						GatedControl(h, { grants: view.grants }, "error_issues:triage", (isDisabled) =>
							Button(
								h,
								{
									size: "sm",
									variant: "outline",
									isDisabled,
									isLoading: view.model.busy.includes("unmerge"),
								},
								["Unmerge"],
							).on("click", IssueMessage.ClickedUnmerge()),
						),
					),
				),
			]

type Signal = ReturnType<typeof signalOf>

const signalOfDetail = (view: IssueView, detail: Detail): Signal | null =>
	view.window === null ? null : signalOf(detail.timeseries, chartWindowOf(view.window))

/** The occurrences chart, or its frame while the theme and the chart runtime load. */
const ChartSlot = (h: H, view: IssueView, detail: Detail) => {
	const chartWindow = view.window === null ? null : chartWindowOf(view.window)
	return chartWindow === null || view.chartTheme === null
		? PanelChartBody(h).children(
				chartCaption(
					h,
					Skeleton(h, { className: "inline-block h-3 w-8 align-middle" }),
					chartWindow?.bucketMs ?? null,
					false,
				),
				SkeletonBlock(h, { height: "44" }),
			)
		: occurrenceChart(h, view.model.chart, {
				points: occurrencePointsOf(detail.timeseries, chartWindow),
				severity: detail.issue.severity,
				window: chartWindow,
				markers: occurrenceMarkersOf(detail),
				theme: view.chartTheme,
				timeZone: view.timeZone,
			})
}

const windowCountOf = (detail: Detail) =>
	Arr.reduce(detail.timeseries, 0, (sum, bucket) => Num.sum(sum, bucket.count))

const Overview = (h: H, view: IssueView, detail: Detail, signal: Signal | null) => {
	const { issue } = detail
	const statInputs = {
		windowCount: windowCountOf(detail),
		windowLabel: windowLabel(view.search),
		buckets:
			view.window === null || signal === null
				? null
				: {
						label: formatBucket(chartWindowOf(view.window).bucketMs),
						count: signal.dense.length,
						total: Arr.reduce(signal.dense, 0, (sum, count) => Num.sum(sum, count)),
					},
		surge: signal?.surge ?? null,
		...clockOf(view),
	}
	// Getting it fixed is a member's job: an analyst only reads an investigation that already ran.
	const investigation = linkedInvestigationOf(view)
	const fix =
		canRunInvestigations(view) || investigation !== null
			? [GetItFixedPanel(h, view, issue, investigation, view.aiCardGate)]
			: []
	const anomalies = RelatedAnomaliesSection(h, view.anomalies, clockOf(view))
	return VStack(h, { gap: "4" }).children(
		MergedNotice(h, view, issue),
		issue.kind === "alert"
			? [AlertSourceCard(h, issue), IssueStats(h, issue, statInputs), ...fix, ...anomalies]
			: [
					ExceptionPanel(h, view.model, issue, detail.latestStacktrace, detail.latestStack),
					// How often and since when, over the window's bars: one panel, read top to bottom.
					Panel(h, { className: "shrink-0 overflow-hidden" }).children(
						IssueStats(h, issue, statInputs, { isFlush: true }),
						ChartSlot(h, view, detail),
					),
					...fix,
					...LatestOccurrences(h, view, detail),
					IncidentsPanel(h, view, detail),
					...anomalies,
				],
	)
}

const eventsOf = (view: IssueView) =>
	AsyncResult.isSuccess(view.reads.events) ? view.reads.events.value.events : []

const RightPanel = (h: H, view: IssueView, detail: Detail) => {
	const verification = latestVerificationOf(view)
	const pullRequests = pullRequestsOf(view)
	const isTriager = canTriage(view)
	return VStack(h, { gap: "4" })
		.onMount(MountRightRail())
		.children(
			IssueSidebar(h, view, detail.issue, detail.environments, windowCountOf(detail)),
			VStack(h, { gap: "4", className: "px-4 pb-4" }).children(
				verification !== null
					? VerificationCard(h, verification, detail.issue, eventsOf(view), view.nowMs)
					: isTriager &&
						  AWAITING_FIX_STATES.has(detail.issue.workflowState) &&
						  AsyncResult.isSuccess(view.reads.pullRequests) &&
						  pullRequests.length === 0
						? AttachNudge(h)
						: null,
				PullRequestsPanel(h, view.reads.pullRequests, {
					isBusy: view.model.isAttaching || view.model.isDetaching,
					canTriage: isTriager,
					grants: view.grants,
				}),
			),
		)
}

const ActivityTab = (h: H, view: IssueView, detail: Detail) => {
	const { issue } = detail
	const events = eventsOf(view)
	const participants = [
		...(issue.leaseHolder ? [issue.leaseHolder] : []),
		...(issue.assignedActor ? [issue.assignedActor] : []),
		...Arr.flatMap(Arr.reverse(events), (event) => (event.actor ? [event.actor] : [])),
	]
	const failed = (failure: LoadFailure) =>
		ErrorState(h, {
			failure,
			title: "Couldn't load the activity timeline",
			variant: "inline",
			onRetry: IssueMessage.ClickedRetryEvents(),
		})
	return BodySection(h, { id: "activity", title: "Activity" }, [
		AsyncResult.matchWithError(view.reads.events, {
			onInitial: () => Skeleton(h, { className: "h-20 w-full" }),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: (result) =>
				IssueTimeline(
					h,
					result.value.events,
					escalationsOf(view),
					clockOf(view),
					view.model.isShowingEarlier,
					view.markdown,
				),
		}),
		CommentComposer(h, {
			draft: view.model.commentDraft,
			isPosting: view.model.isCommenting,
			participants,
			canComment: canTriage(view),
			platform: view.platform,
		}),
	])
}

const OtherTab = (h: H, view: IssueView, tab: "occurrences" | "activity" | "grouping", detail: Detail) => {
	if (tab === "grouping")
		return GroupingTab(
			h,
			view,
			detail.issue.mergedIntoIssueId !== null || detail.issue.archivedAt !== null,
		)
	if (tab === "activity") return ActivityTab(h, view, detail)
	return BodySection(
		h,
		{
			id: "occurrences",
			title: "Latest occurrences",
			count:
				detail.sampleTraces.length === 0
					? undefined
					: `${detail.sampleTraces.length} sampled in this window`,
		},
		[
			OccurrencesTable(h, detail.sampleTraces, clockOf(view), {
				columns: occurrenceColumnsOf(detail.sampleTraces),
				userHref: (userId) => affectedUserHref(userId, view.search),
			}),
			...OccurrenceSetupFoot(h, detail),
		],
	)
}

const SeverityConfirmDialog = (h: H, view: IssueView) =>
	ConfirmDialog(h, {
		id: "issue-severity-confirm",
		open: view.model.pendingSeverity !== null,
		onClose: IssueMessage.ClosedSeverityConfirm(),
		tone: "default",
		hasIcon: false,
		title: `Change severity to ${view.model.pendingSeverity?.severity ?? ""}?`,
		description: [`This notifies ${Arr.join(view.model.pendingSeverity?.destinationNames ?? [], ", ")}.`],
		confirmLabel: "Change severity and notify",
		onConfirm: IssueMessage.ClickedConfirmSeverity(),
	})

export const IssueLoaded = (
	h: H,
	view: IssueView,
	detail: Detail,
	extras: Readonly<{ rails: RailSheets<IssueMessage>; github: GithubState }>,
) => {
	const picked = tabOf(view.search)
	// An alert-fed issue has no exceptions to group: its Grouping link is hidden, the URL reads Overview.
	const tab = picked === "grouping" && detail.issue.kind !== "error" ? "overview" : picked
	const signal = signalOfDetail(view, detail)
	return DashboardPage(
		h,
		{
			titleContent: HeaderTitle(
				h,
				detail.issue,
				linkedInvestigationOf(view),
				view.anomalies,
				signal?.surge ?? null,
			),
			actions: HeaderActions(h, view, detail.issue),
			tabs: IssueTabs(h, view.issueId, view.search, {
				active: tab,
				showOccurrences: detail.issue.kind === "error",
				occurrenceCount: detail.sampleTraces.length,
				activityCount: Num.sum(eventCountOf(view), escalationsOf(view).length),
			}),
			rightPanel: RightPanel(h, view, detail),
			rails: extras.rails,
		},
		[
			tab === "overview" ? Overview(h, view, detail, signal) : OtherTab(h, view, tab, detail),
			SeverityConfirmDialog(h, view),
			AttachDialog(
				h,
				view.model,
				extras.github,
				AsyncResult.isSuccess(view.reads.vcsPullRequests) ? view.reads.vcsPullRequests.value : null,
			),
		],
	)
}
